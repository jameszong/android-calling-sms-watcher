package com.zongxin.androidphonemonitor.helper;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.UriMatcher;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Binder;
import android.util.Log;

/**
 * APM 辅助读取器唯一组件：只读 ContentProvider，仅供 adb shell（UID 2000/root 0）经
 * content query 读取本机短信与通话记录。
 *
 * 设计红线：
 *  - 只读：insert/update/delete 一律抛 UnsupportedOperationException；不写任何文件；
 *  - 无网络：APK 不申请 INTERNET 权限；
 *  - 仅放行 shell/root：query 首行校验 Binder.getCallingUid()；
 *  - 投影固定，便于 PC 端解析：
 *      /sms     -> _id,date,type,address,body
 *      /calllog -> _id,date,type,number,duration,name
 *      /status  -> sms_max_id,sms_count,call_max_id,call_count
 *  - 分页：代码内固定 limit 200，按 sortOrder（默认 _id ASC）取前 200 行；
 *    增量读取靠 selection（如 _id > ?）实现，无服务端状态。
 */
public class ExportProvider extends ContentProvider {

    private static final String AUTHORITY =
            "com.zongxin.androidphonemonitor.helper.exports";

    private static final Uri SMS_URI = Uri.parse("content://sms");
    private static final Uri CALL_LOG_URI = Uri.parse("content://call_log/calls");

    private static final String[] SMS_PROJECTION =
            { "_id", "date", "type", "address", "body" };
    private static final String[] CALL_LOG_PROJECTION =
            { "_id", "date", "type", "number", "duration", "name" };
    private static final String[] STATUS_PROJECTION =
            { "sms_max_id", "sms_count", "call_max_id", "call_count" };

    private static final int CODE_SMS = 1;
    private static final int CODE_CALL_LOG = 2;
    private static final int CODE_STATUS = 3;

    /** 单次返回行数上限（分页窗）。 */
    private static final int PAGE_LIMIT = 200;

    private static final String TAG = "APMHelper";

    private static final UriMatcher MATCHER = new UriMatcher(UriMatcher.NO_MATCH);
    static {
        MATCHER.addURI(AUTHORITY, "sms", CODE_SMS);
        MATCHER.addURI(AUTHORITY, "calllog", CODE_CALL_LOG);
        MATCHER.addURI(AUTHORITY, "status", CODE_STATUS);
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        enforceShellCaller();
        switch (MATCHER.match(uri)) {
            case CODE_SMS:
                return queryPaged(SMS_URI, SMS_PROJECTION, selection, selectionArgs, sortOrder);
            case CODE_CALL_LOG:
                return queryPaged(CALL_LOG_URI, CALL_LOG_PROJECTION, selection, selectionArgs, sortOrder);
            case CODE_STATUS:
                return queryStatus();
            default:
                throw new UnsupportedOperationException("Unknown uri: " + uri);
        }
    }

    /** adb shell 的固定 UID（android.os.Process.SHELL_UID 为 @hide 常量，公开 SDK 不可引用）。 */
    private static final int SHELL_UID = 2000;
    private static final int ROOT_UID = 0;

    /** 只允许 adb shell（2000）或 root（0）调用；其余 UID 直接拒绝。 */
    private void enforceShellCaller() {
        final int uid = Binder.getCallingUid();
        if (uid != SHELL_UID && uid != ROOT_UID) {
            throw new SecurityException(
                    "APM helper provider is shell-only, calling uid=" + uid);
        }
    }

    /**
     * 查询底层 provider（固定投影），复制前 PAGE_LIMIT 行进 MatrixCursor。
     * selection/selectionArgs/sortOrder 原样透传；sortOrder 为空时用 _id ASC。
     * 内查询必须 clearCallingIdentity：否则以 shell(2000) 身份访问 SmsProvider，
     * 在 MIUI 上会被静默过滤为空结果（2026-11-13 真机实证）。
     */
    private Cursor queryPaged(Uri target, String[] fixedProjection,
                              String selection, String[] selectionArgs, String sortOrder) {
        String order = (sortOrder == null || sortOrder.trim().isEmpty())
                ? "_id ASC" : sortOrder;
        Cursor raw = null;
        final long token = Binder.clearCallingIdentity();
        try {
            raw = getContext().getContentResolver()
                    .query(target, fixedProjection, selection, selectionArgs, order);
            Log.i(TAG, "queryPaged target=" + target + " selection=" + selection
                    + " raw=" + (raw == null ? "null" : ("count=" + raw.getCount())));
            MatrixCursor out = new MatrixCursor(fixedProjection);
            if (raw != null) {
                int n = 0;
                while (n < PAGE_LIMIT && raw.moveToNext()) {
                    Object[] row = new Object[fixedProjection.length];
                    for (int i = 0; i < fixedProjection.length; i++) {
                        int idx = raw.getColumnIndex(fixedProjection[i]);
                        row[i] = (idx < 0 || raw.isNull(idx)) ? null : raw.getString(idx);
                    }
                    out.addRow(row);
                    n++;
                }
            }
            return out;
        } finally {
            if (raw != null) {
                raw.close();
            }
            Binder.restoreCallingIdentity(token);
        }
    }

    /** 状态行：短信/通话记录的 max(_id) 与 count(*)；查询失败记 -1 并写 log，不抛。 */
    private Cursor queryStatus() {
        long smsMax = -1L, smsCount = -1L, callMax = -1L, callCount = -1L;
        final long token = Binder.clearCallingIdentity();
        try {
            long[] r = aggregate(SMS_URI);
            smsMax = r[0];
            smsCount = r[1];
            r = aggregate(CALL_LOG_URI);
            callMax = r[0];
            callCount = r[1];
        } finally {
            Binder.restoreCallingIdentity(token);
        }
        MatrixCursor out = new MatrixCursor(STATUS_PROJECTION, 1);
        out.addRow(new Object[] { smsMax, smsCount, callMax, callCount });
        return out;
    }

    /** 聚合查询 {max(_id), count(*)}；失败按 {-1,-1} 返回并记 log。 */
    private long[] aggregate(Uri target) {
        Cursor c = null;
        try {
            c = getContext().getContentResolver().query(target,
                    new String[] { "max(_id) AS m", "count(*) AS n" }, null, null, null);
            if (c != null && c.moveToFirst()) {
                return new long[] { c.getLong(0), c.getLong(1) };
            }
        } catch (Exception e) {
            Log.w(TAG, "aggregate failed for " + target + ": " + e);
        } finally {
            if (c != null) {
                c.close();
            }
        }
        return new long[] { -1L, -1L };
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("read-only provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("read-only provider");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("read-only provider");
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }
}
