"""Explicit, single-frame CSI capture for the authenticated vision flow."""
# 树莓派摄像头捕获与上传。拍摄受授权、隐私状态、有效期及请求编号约束。
import base64
import re
import shutil
import subprocess
import threading
import time
from http.client import HTTPException, IncompleteRead
from urllib.error import HTTPError, URLError


MAX_JPEG_BYTES = 1024 * 1024
NOTICE_SECONDS = 1.5
NOTICE_WAIT_SECONDS = 10
HTTPS_FRESH_SECONDS = 10
PROBE_RETRY_SECONDS = 5


def now_ms():
    return time.time_ns() // 1_000_000


class CaptureError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code

# 选择设备支持的摄像头程序，在树莓派本地生成一张 JPEG。
class Camera:
    def __init__(self, config):
        self.enabled = isinstance(config, dict) and config.get('enabled') is True
        self.program = None

    def probe(self):
        if not self.enabled:
            return
        for name in ('rpicam-jpeg', 'libcamera-jpeg'):
            program = shutil.which(name)
            if program is None:
                continue
            try:
                result = subprocess.run([program, '--list-cameras'], stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, timeout=3, check=True)
            except (OSError, subprocess.SubprocessError):
                continue
            if re.search(rb'^\s*0\s*:\s*\S+', result.stdout, re.MULTILINE):
                self.program = program
                return

    @property
    def available(self):
        return self.enabled and self.program is not None
    # 在调用设备前检查捕获许可，限制拍摄时间，生成临时图片供后续处理。
    def capture(self, check_permitted):
        check_permitted()
        deadline = time.monotonic() + 4
        with subprocess.Popen([self.program, '--nopreview', '--timeout', '500',
                               '--width', '1280', '--height', '960', '--quality', '80',
                               '--output', '-'], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as process:
            try:
                while True:
                    check_permitted()
                    if time.monotonic() >= deadline:
                        raise CaptureError('camera_failed', '摄像头拍摄超时。')
                    try:
                        image, _ = process.communicate(timeout=.1)
                        break
                    except subprocess.TimeoutExpired:
                        continue
            finally:
                if process.poll() is None:
                    process.kill()
        if (process.returncode or not 20 < len(image) <= MAX_JPEG_BYTES
                or not image.startswith(b'\xff\xd8\xff') or not image.endswith(b'\xff\xd9')):
            raise CaptureError('camera_failed', '摄像头未返回有效的单张 JPEG。')
        return image

# 管理一次远程拍照任务的提示、确认、采集、上传和回执，防止另一条请求误用照片。
class VisionCapture:
    def __init__(self, edge, config):
        self.edge = edge
        self.camera = Camera(config)
        self.job = None
        self.worker = None
        if self.camera.enabled:
            threading.Thread(target=self.probe_until_ready, daemon=True).start()

    def probe_until_ready(self):
        # Enumerating cameras opens no capture. The camera may appear after service startup.
        while not self.edge.stop.is_set():
            self.camera.probe()
            if self.camera.available or self.edge.stop.wait(PROBE_RETRY_SECONDS):
                return

    def status(self):
        job = self.job
        notice = {'id': job['id'], 'until': job['expires']} if job else None
        return {'available': self.camera.available, 'notice': notice}

    def revoke(self):
        if self.job:
            self.job['revoked'] = True

    def confirm_notice(self, notice_id):
        job = self.job
        if job and notice_id == job['id'] and job['noticedAt'] is None:
            if self.edge.display_mode == 'awake' and now_ms() < job['expires']:
                job['noticedAt'] = time.monotonic()

    def check_permitted(self, expires):
        with self.edge.lock:
            if self.edge.stop.is_set() or not self.edge.clock_valid or now_ms() >= expires:
                raise CaptureError('expired', '拍摄已过期，请重新确认。')
            if ((self.job and self.job['revoked'])
                    or self.edge.store.get('plan', {}).get('settings', {}).get('privacy') is not False):
                raise CaptureError('camera_privacy', '隐私模式下不能拍摄。')
            if self.edge.display_mode != 'awake':
                raise CaptureError('camera_sleep', '请先唤醒实体镜面，再请求拍摄。')
            if not self.camera.available:
                raise CaptureError('camera_unavailable', '摄像头未启用或未检测到。')
            last_sync = self.edge.last_https_sync
            if last_sync is None or time.monotonic() - last_sync >= HTTPS_FRESH_SECONDS:
                raise CaptureError('camera_offline', '树莓派的云端连接已中断。')
    # 接收一条带编号和过期时间的拍摄命令，为有效任务建立独立执行上下文。
    def start(self, command, report):
        cid = command['id']
        if not report or not re.fullmatch(r'[A-Za-z0-9_-]{8,80}', cid):
            return {'ok': False, 'code': 'camera_invalid', 'reply': '相机指令无效。', 'at': now_ms()}
        with self.edge.lock:
            if self.job and self.job['id'] == cid:
                return {'ok': True, 'pending': True, 'reply': '正在等待拍摄完成。', 'at': now_ms()}
            existing = self.edge.store.get('command:' + cid)
            if existing:
                if existing.get('cameraStarted'):
                    error = CaptureError('camera_interrupted', '设备重启，本次拍摄结果未确认。')
                    return self.finish(cid, self.failure(error))
                self.edge.receipt(cid, existing)
                return existing
            try:
                expires = command.get('expiresAt', command.get('expires'))
                if type(expires) is not int or command.get('params') != {}:
                    raise CaptureError('camera_invalid', '相机指令无效。')
                self.check_permitted(expires)
                if self.job:
                    raise CaptureError('camera_busy', '已有一次拍摄正在进行。')
            except CaptureError as error:
                return self.finish(cid, self.failure(error))
            # Commit before launching the worker. Replayed IDs can never reopen the camera.
            self.edge.store.put('command:' + cid, {'cameraStarted': True})
            self.job = {'id': cid, 'expires': expires, 'noticedAt': None, 'revoked': False}
            self.worker = threading.Thread(target=self.run, args=(self.job,), daemon=True)
            self.worker.start()
            return {'ok': True, 'pending': True, 'reply': '等待实体镜面显示拍摄提示。', 'at': now_ms()}

    def run(self, job):
        cid = job['id']
        path = 'vision/captures/' + cid

        def check_permitted():
            self.check_permitted(job['expires'])

        captured_at = None
        try:
            notice_deadline = time.monotonic() + NOTICE_WAIT_SECONDS
            while True:
                check_permitted()
                stamp = time.monotonic()
                noticed_at = job['noticedAt']
                # noticedAt 由实体镜面回报，表示屏幕上的提示确实出现了。
                # 从这时再等 NOTICE_SECONDS（1.5 秒），给镜前的人时间看见提示。
                if noticed_at is not None and stamp - noticed_at >= NOTICE_SECONDS:
                    break
                # 镜面没回报就等到超时，返回错误，让调用方知道本次没有拍照。
                if noticed_at is None and stamp >= notice_deadline:
                    raise CaptureError('camera_notice_timeout', '实体镜面未确认已显示提示，未拍摄。')
                self.edge.stop.wait(.05)

            try:
                allowed = self.edge.request(path)
            except (OSError, ValueError, HTTPException):
                allowed = None
            if not isinstance(allowed, dict) or allowed.get('ok') is not True:
                raise CaptureError('camera_not_authorized', '云端拍摄授权已失效或无法确认，未拍摄。')
            check_permitted()
            # 只取一张 JPEG，capturedAt 记的是照片采完的时刻。
            image = self.camera.capture(check_permitted)
            captured_at = now_ms()
            # 等待或拍摄时用户仍可取消。再次校验通过才把 JPEG 编码到上传请求里。
            check_permitted()
            encoded = 'data:image/jpeg;base64,' + base64.b64encode(image).decode('ascii')
            uploaded = self.upload(path, {'image': encoded, 'capturedAt': captured_at}, check_permitted)
            if not isinstance(uploaded, dict) or uploaded.get('ok') is not True:
                raise CaptureError('camera_upload_failed', '本次拍摄未获云端接收确认。')
            result = {'ok': True, 'code': 'captured', 'reply': '已拍摄一张并送达云端。', 'at': now_ms()}
        except CaptureError as error:
            result = self.failure(error)
        except (OSError, subprocess.SubprocessError):
            result = self.failure(CaptureError('camera_failed', '摄像头拍摄失败。'))
        if captured_at is not None:
            result['capturedAt'] = captured_at

        with self.edge.lock:
            try:
                self.finish(cid, result)
            finally:
                self.job = None
    # 只在许可仍有效时把本次图片送给平台，通过该请求的编号完成关联。
    def upload(self, path, payload, check_permitted):
        for attempt in range(2):
            check_permitted()
            try:
                return self.edge.request(path, payload)
            except HTTPError:
                return None
            except (TimeoutError, ConnectionError, IncompleteRead):
                if attempt:
                    return None
            except URLError as error:
                if attempt or not isinstance(error.reason, (TimeoutError, ConnectionError, IncompleteRead)):
                    return None
            except (OSError, ValueError, HTTPException):
                return None

    def failure(self, error):
        return {'ok': False, 'code': error.code, 'reply': str(error), 'at': now_ms()}

    def finish(self, cid, result):
        with self.edge.store.transaction():
            self.edge.store.put('command:' + cid, result)
            self.edge.receipt(cid, result)
        return result

    def close(self):
        if self.worker:
            self.worker.join(timeout=6)
