package io.beldex.opsmonitor;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLException;

/**
 * Asks an address whether it is a Beldex Ops Monitor: GET /api/session answers
 * {"authenticated": true|false} without signing in. Nothing else is ever requested by this app;
 * the dashboard itself is loaded by the browser.
 */
final class ServerCheck {

    enum Outcome { OK, UNKNOWN_HOST, NO_ANSWER, CERTIFICATE, REDIRECT, NOT_A_MONITOR, OTHER }

    static final class Result {
        final Outcome outcome;
        /** REDIRECT: the origin it points to, if any. NOT_A_MONITOR and OTHER: a short reason. */
        final String detail;

        Result(Outcome outcome, String detail) {
            this.outcome = outcome;
            this.detail = detail;
        }
    }

    private static final int TIMEOUT_MS = 10_000;
    private static final int MAX_BODY = 64 * 1024;

    private ServerCheck() {}

    /** Blocking; call it off the main thread. */
    static Result run(String origin) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(origin + "/api/session").openConnection();
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false); // the address that is saved must be the one that answers
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("User-Agent", "BeldexOpsMonitor-Android/" + BuildConfig.VERSION_NAME);

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                return new Result(Outcome.REDIRECT, redirectTarget(origin, conn.getHeaderField("Location")));
            }
            if (status != 200) return new Result(Outcome.NOT_A_MONITOR, "HTTP " + status);
            return looksLikeMonitor(readBody(conn))
                    ? new Result(Outcome.OK, null)
                    : new Result(Outcome.NOT_A_MONITOR, "HTTP 200");
        } catch (UnknownHostException e) {
            return new Result(Outcome.UNKNOWN_HOST, null);
        } catch (SSLException e) {
            return new Result(Outcome.CERTIFICATE, null);
        } catch (SocketTimeoutException | SocketException e) {
            return new Result(Outcome.NO_ANSWER, null);
        } catch (IOException | RuntimeException e) {
            String reason = e.getMessage();
            return new Result(Outcome.OTHER, reason == null || reason.isEmpty() ? e.getClass().getSimpleName() : reason);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static boolean looksLikeMonitor(String body) {
        try {
            return new JSONObject(body).opt("authenticated") instanceof Boolean;
        } catch (Exception e) {
            return false;
        }
    }

    private static String readBody(HttpURLConnection conn) throws IOException {
        try (InputStream in = conn.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while (out.size() <= MAX_BODY && (n = in.read(buf)) != -1) out.write(buf, 0, n);
            if (out.size() > MAX_BODY) return "";
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    /** The origin a redirect leads to when it is another one that could be entered instead. */
    private static String redirectTarget(String origin, String location) {
        if (location == null) return null;
        try {
            String target = ServerAddress.parse(location).origin;
            return target.equals(origin) ? null : target;
        } catch (ServerAddress.InvalidAddressException e) {
            return null; // relative, or not an address this app accepts
        }
    }
}
