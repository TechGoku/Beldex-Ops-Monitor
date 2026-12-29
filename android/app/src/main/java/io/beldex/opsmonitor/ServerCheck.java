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
import java.security.cert.CertPathValidatorException;
import java.security.cert.CertificateException;
import java.util.Locale;

import javax.net.ssl.SSLException;
import javax.net.ssl.SSLPeerUnverifiedException;

/**
 * Asks an address whether it is a Beldex Ops Monitor: GET /api/session answers
 * {"authenticated": true|false} without signing in. Nothing else is ever requested by this app;
 * the dashboard itself is loaded by the browser.
 */
final class ServerCheck {

    /**
     * CERTIFICATE: https answered, but Android does not accept the certificate. NOT_HTTPS: the
     * answer to an https request was not encrypted at all. TLS: any other failure to set up the
     * secure connection, such as a server that only speaks a TLS version this Android lacks.
     */
    enum Outcome { OK, UNKNOWN_HOST, NO_ANSWER, CERTIFICATE, NOT_HTTPS, TLS, REDIRECT, NOT_A_MONITOR, OTHER }

    static final class Result {
        final Outcome outcome;
        /** REDIRECT: the origin it points to, if any. TLS, NOT_A_MONITOR and OTHER: a short reason. */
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
            return forTlsFailure(e);
        } catch (SocketTimeoutException | SocketException e) {
            return new Result(Outcome.NO_ANSWER, null);
        } catch (IOException | RuntimeException e) {
            return new Result(Outcome.OTHER, reason(e));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Sorts the ways a secure connection fails into the three the owner can act on differently.
     * The platform reports them all as an SSLException; what tells them apart is the cause (a
     * certificate that was not accepted) or, for an unencrypted answer, only the message text.
     */
    static Result forTlsFailure(SSLException e) {
        StringBuilder said = new StringBuilder();
        Throwable t = e;
        for (int depth = 0; t != null && depth < 8; depth++, t = t.getCause()) {
            if (t instanceof CertificateException || t instanceof CertPathValidatorException
                    || t instanceof SSLPeerUnverifiedException) {
                return new Result(Outcome.CERTIFICATE, null);
            }
            if (t.getMessage() != null) said.append(t.getMessage()).append('\n');
        }
        String text = said.toString().toLowerCase(Locale.ROOT);
        // "HTTP/1.1 400 ..." where a TLS record was expected. Android words it in two ways,
        // depending on which of its two socket implementations is in use; the JDK in a third.
        if (text.contains("wrong_version_number") || text.contains("unable to parse tls packet header")
                || text.contains("unrecognized ssl message") || text.contains("plaintext connection")) {
            return new Result(Outcome.NOT_HTTPS, null);
        }
        if (text.contains("protocol_version")) return new Result(Outcome.TLS, "TLS version not supported");
        return new Result(Outcome.TLS, reason(e));
    }

    /** One short line saying what went wrong, for the message on the setup screen. */
    private static String reason(Exception e) {
        String reason = e.getMessage();
        if (reason == null || reason.trim().isEmpty()) return e.getClass().getSimpleName();
        reason = reason.trim();
        int lineEnd = reason.indexOf('\n');
        if (lineEnd > 0) reason = reason.substring(0, lineEnd).trim();
        return reason.length() > 120 ? reason.substring(0, 120) + "\u2026" : reason;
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
