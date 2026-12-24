package org.dsh.avdsmoke;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.webkit.WebView;
import java.io.File;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;

// Test-only APK. No change to the signed product, no run-as or adb root.
public final class Smoke extends Instrumentation {
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    private static void writeNew(File f, String value) throws Exception {
        Files.write(f.toPath(), value.getBytes(StandardCharsets.UTF_8), StandardOpenOption.CREATE_NEW);
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            Context app = getTargetContext();
            int uid = Process.myUid();
            if (!"ranchu".equals(Build.HARDWARE) || !"x86_64".equals(Build.SUPPORTED_ABIS[0])
                    || uid < 10000 || uid != app.getApplicationInfo().uid) {
                throw new IllegalStateException();
            }
            File root = app.getFilesDir();
            File log = new File(root, "engine.log");
            String previous = new String(Files.readAllBytes(log.toPath()), StandardCharsets.UTF_8);
            if (!previous.contains("dsh web: http://127.0.0.1:")
                    || previous.contains("CANNOT LINK EXECUTABLE")
                    || previous.contains("host preparation failed")
                    || !new File(root, ".snapshot-fingerprint").isFile()
                    || new File(root, ".snapshot-transaction").exists()) {
                throw new IllegalStateException();
            }
            // Only after an unmodified launcher cold boot. Never overwrite an existing profile.
            if (!new File(root, "home/MobileSmoke").mkdir()) throw new IllegalStateException();
            writeNew(new File(root, "home/.dsh/.env"), "DEEPSEEK_BASE_URL=http://127.0.0.1:18651\n");
            writeNew(new File(root, "deepseek-key.txt"), "synthetic-smoke-only\n");
            runOnMainSync(() -> WebView.setWebContentsDebuggingEnabled(true));
            Intent launch = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
            startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            long deadline = SystemClock.elapsedRealtime() + 900000;
            while (SystemClock.elapsedRealtime() < deadline) {
                HttpURLConnection conn = (HttpURLConnection) new URL("http://127.0.0.1:18651/done").openConnection();
                conn.setConnectTimeout(2000);
                conn.setReadTimeout(2000);
                int status = conn.getResponseCode();
                conn.disconnect();
                if (status == 204) {
                    result.putString("smoke", "cold-log-and-session");
                    finish(Activity.RESULT_OK, result);
                    return;
                }
                SystemClock.sleep(1000);
            }
            throw new IllegalStateException();
        } catch (Exception error) {
            // Never forward engine.log, cookies, web URLs or model requests.
            result.putString("failed", error.getClass().getSimpleName());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
