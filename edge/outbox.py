"""Durable uplink sequence and raw records. Broker PUBACK alone never deletes data."""
import json
from pathlib import Path
import shutil
import sqlite3
import threading
import time
# 树莓派持久化发件箱。先存再发，云端明示确认后才标记成功，断网期间的记录能在重连后补传。
MIN_SENSOR_FREE_BYTES = 4 * 2 ** 30
RESUME_SENSOR_FREE_BYTES = 5 * 2 ** 30


def is_sensor_history(channel, frame):
    return channel == 'telemetry' or channel == 'events' and frame.get('type') == 'sensor.changed'

# 按设备维护递增序号，用同一编号追踪同一帧在多个传输通道上的送达结果。
class Outbox:
    def __init__(self, path, device_id):
        self.device_id, self.lock = device_id, threading.RLock()
        self.directory = Path(path).parent
        self.sensor_history_paused = False
        self.disk_check_after = float('-inf')
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA busy_timeout=5000')
        self.db.executescript('''CREATE TABLE IF NOT EXISTS sequence(device TEXT PRIMARY KEY,n INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS frames(deviceId TEXT NOT NULL,seq INTEGER NOT NULL,
          channel TEXT NOT NULL,data TEXT NOT NULL,sourceKey TEXT UNIQUE,persistedAt INTEGER,
          PRIMARY KEY(deviceId,seq));''')
        columns = {row[1] for row in self.db.execute('PRAGMA table_info(frames)')}
        if 'rejectedAt' not in columns:
            self.db.execute('ALTER TABLE frames ADD COLUMN rejectedAt INTEGER')
            self.db.execute('ALTER TABLE frames ADD COLUMN rejectReason TEXT')
        self.db.commit()
    # 磁盘空间不足时暂停继续累积传感器历史，给关键状态和回执预留存储。
    def can_record_sensors(self):
        now = time.monotonic()
        if now >= self.disk_check_after:
            self.disk_check_after = now + 5
            try:
                free = shutil.disk_usage(self.directory).free
                limit = RESUME_SENSOR_FREE_BYTES if self.sensor_history_paused else MIN_SENSOR_FREE_BYTES
                self.sensor_history_paused = free < limit
            except OSError:
                self.sensor_history_paused = True
        return not self.sensor_history_paused

    def prepare_sensor_retention(self):
        with self.lock, self.db:
            self.db.execute('''CREATE INDEX IF NOT EXISTS frames_confirmed_sensor_sample_age
                ON frames(deviceId, CAST(json_extract(data,'$.sampledAt') AS INTEGER))
                WHERE persistedAt IS NOT NULL AND rejectedAt IS NULL
                  AND channel IN ('telemetry', 'events')''')

    def prune_confirmed_sensors(self, before_ms, limit=300):
        with self.lock, self.db:
            return self.db.execute('''DELETE FROM frames WHERE rowid IN (
                SELECT rowid FROM frames WHERE deviceId=? AND persistedAt IS NOT NULL
                  AND rejectedAt IS NULL AND channel IN ('telemetry', 'events')
                  AND CAST(json_extract(data,'$.sampledAt') AS INTEGER)<?
                  AND (channel='telemetry' OR json_extract(data,'$.type')='sensor.changed')
                ORDER BY CAST(json_extract(data,'$.sampledAt') AS INTEGER) LIMIT ?
            )''', (self.device_id, before_ms, limit)).rowcount
    # 在同一事务内分配序号并保存完整消息。source_key 可以把一次已执行回执的重复入箱合并。
    def append(self, channel, fields, quality='ok', source_key=None):
        if channel not in ('telemetry', 'events', 'status', 'acks'):
            raise ValueError('invalid uplink channel')
        with self.lock:
            self.db.execute('BEGIN IMMEDIATE')  # 在事务内找到下一个序号并写入原始帧，避免多个线程取得同一个序号。
            try:
                if source_key:  # 已执行的回执带有来源键。重试补入同一个回执时直接复用旧帧。
                    old = self.db.execute('SELECT data FROM frames WHERE sourceKey=?', (source_key,)).fetchone()
                    if old:
                        self.db.commit()
                        return json.loads(old[0])
                row = self.db.execute('SELECT n FROM sequence WHERE device=?', (self.device_id,)).fetchone()
                seq = (row[0] if row else 0)+1  # 每个设备独立维护递增序号，树莓派重启后仍从数据库中的值往后分配。
                frame = dict(fields, deviceId=self.device_id, seq=seq,  # 每帧包含设备身份、序号、采样时间和质量。业务字段由遥测、状态、事件或回执填入。
                             sampledAt=int(time.time()*1000), quality=quality)
                self.db.execute('INSERT INTO sequence VALUES(?,?) ON CONFLICT(device) DO UPDATE SET n=excluded.n', (self.device_id, seq))
                self.db.execute('INSERT INTO frames(deviceId,seq,channel,data,sourceKey,persistedAt) VALUES(?,?,?,?,?,NULL)',  # 新记录的 persistedAt 为 NULL，表示还在等待云端应用层确认入库。
                                (self.device_id, seq, channel, json.dumps(frame, ensure_ascii=False), source_key))
                self.db.commit()
                return frame
            except Exception:
                self.db.rollback()
                raise
    # 分批取待传数据，设备回执和状态优先于大批传感器历史。
    def pending(self, limit=64, *, include_sensor_history=True):
        with self.lock:
            return [(channel,json.loads(data)) for channel,data in self.db.execute('''
                SELECT channel,data FROM frames WHERE deviceId=? AND persistedAt IS NULL AND rejectedAt IS NULL
                    AND (? OR channel!='telemetry' AND (channel!='events' OR json_extract(data,'$.type') IS NOT 'sensor.changed'))
                ORDER BY CASE WHEN channel='status' THEN 0 WHEN channel='acks' THEN 1 ELSE 2 END,
                    CASE WHEN channel='status' THEN -seq ELSE seq END LIMIT ?
            ''', (self.device_id, include_sensor_history, limit)).fetchall()]
    # 只接受本设备且带有效序号与入库时间的回执。已被确认的同一帧保留原来的入库时间。
    def confirm(self, receipt):
        if receipt.get('deviceId') != self.device_id or receipt.get('accepted',True) is not True:
            return False
        seq=receipt.get('ackSeq',receipt.get('seq'))
        at=receipt.get('persistedAt')
        if type(seq) is not int or type(at) is not int or at <= 0:
            return False
        with self.lock:
            self.db.execute('UPDATE frames SET persistedAt=? WHERE deviceId=? AND seq=? AND persistedAt IS NULL', (at,self.device_id,seq))
            self.db.commit()
        return True
    # 明确拒收的消息记下失败原因，不再按临时断网重发。
    def reject(self, receipt):
        """Keep immutable raw data, but isolate permanently rejected frames."""
        if receipt.get('deviceId') != self.device_id or receipt.get('code') not in (400,409,413,404):  # 指定的永久拒绝状态可结束重发，原帧和失败原因仍在本地供检查。
            return False
        seq=receipt.get('ackSeq')
        if type(seq) is not int:
            return False
        with self.lock:
            self.db.execute('UPDATE frames SET rejectedAt=?,rejectReason=? WHERE deviceId=? AND seq=? AND persistedAt IS NULL',
                (int(time.time()*1000),str(receipt.get('reason','rejected'))[:200],self.device_id,seq))
            self.db.commit()
        return True

    def rejected_count(self):
        with self.lock:
            return self.db.execute('SELECT count(*) FROM frames WHERE deviceId=? AND rejectedAt IS NOT NULL', (self.device_id,)).fetchone()[0]

    def counts(self):
        with self.lock:
            total, pending, rejected = self.db.execute('''
                SELECT count(*),
                       count(CASE WHEN persistedAt IS NULL AND rejectedAt IS NULL THEN 1 END),
                       count(CASE WHEN persistedAt IS NULL AND rejectedAt IS NOT NULL THEN 1 END)
                FROM frames WHERE deviceId=?
            ''', (self.device_id,)).fetchone()
            return {'total': total, 'pending': pending, 'rejected': rejected}
