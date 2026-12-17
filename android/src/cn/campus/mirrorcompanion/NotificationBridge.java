package cn.campus.mirrorcompanion;
/* 系统通知监听入口。只转发用户已授权且在应用名单内的通知及有效状态变更。 */
import android.app.Notification;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import java.util.Arrays;
import org.json.JSONObject;

public class NotificationBridge extends NotificationListenerService {
    private boolean shouldSync(StatusBarNotification sbn) {
        SharedPreferences settings = BridgeService.prefs(this);
        Notification notice = sbn.getNotification();
        String app = sbn.getPackageName();
        return settings.getBoolean("enabled", false)
            && !getPackageName().equals(app)
            && Arrays.asList(settings.getString("apps", "").split("\\s*,\\s*")).contains(app)
            && notice != null && (notice.flags & Notification.FLAG_GROUP_SUMMARY) == 0;
    }

    private JSONObject identity(StatusBarNotification sbn) throws Exception {
        return new JSONObject().put("app", sbn.getPackageName()).put("key", sbn.getKey())
            .put("postedAt", sbn.getPostTime());
    }

    private void saveFailure() {
        BridgeService.prefs(this).edit().putString("status", "通知暂存失败，请检查存储空间。").apply();
    }
    /* 提取通知来源、标题、正文和时间，规范后交给同步队列。 */
    @Override public void onNotificationPosted(StatusBarNotification sbn) {
        if (!shouldSync(sbn)) return;
        try {
            Bundle extras = sbn.getNotification().extras;
            if (extras == null) extras = Bundle.EMPTY;
            String title = String.valueOf(extras.getCharSequence(Notification.EXTRA_TITLE, "新消息"));
            String body = String.valueOf(extras.getCharSequence(Notification.EXTRA_BIG_TEXT,
                extras.getCharSequence(Notification.EXTRA_TEXT, "")));
            JSONObject row = identity(sbn).put("title", title.substring(0, Math.min(120, title.length())))
                .put("text", body.substring(0, Math.min(2000, body.length())));
            BridgeService.enqueue(this, "notifications", row, 100);
        } catch (Exception ignored) {
            saveFailure();
        }
    }
    /* 按移除原因决定是否向平台上报，同一通知可用原键精确匹配。 */
    @Override public void onNotificationRemoved(StatusBarNotification sbn, RankingMap rankings, int reason) {
        boolean dismissed = reason == REASON_CLICK || reason == REASON_APP_CANCEL
            || reason == REASON_CANCEL || reason == REASON_CANCEL_ALL;
        if (!dismissed || !shouldSync(sbn)) return;
        try {
            BridgeService.enqueue(this, "notifications", identity(sbn).put("event", "dismissed"), 100);
        } catch (Exception ignored) {
            saveFailure();
        }
    }
}
