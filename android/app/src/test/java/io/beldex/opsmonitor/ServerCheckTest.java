package io.beldex.opsmonitor;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.cert.CertPathValidatorException;
import java.security.cert.CertificateException;

import javax.net.ssl.SSLException;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLProtocolException;

/** The setup check against a real HTTP server on this machine. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 26)
public class ServerCheckTest {
    private ServerSocket mServer;
    private String mOrigin;
    private volatile int mStatus = 200;
    private volatile String mBody = "{\"authenticated\":false}";
    private volatile String mLocation;

    /** A minimal HTTP/1.1 server: one canned answer per connection. */
    @Before public void start() throws Exception {
        mServer = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        mOrigin = "http://127.0.0.1:" + mServer.getLocalPort();
        Thread thread = new Thread(() -> {
            while (!mServer.isClosed()) {
                try (Socket socket = mServer.accept()) {
                    BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.ISO_8859_1));
                    String requestLine = in.readLine();
                    for (String line = in.readLine(); line != null && !line.isEmpty(); line = in.readLine()) { /* headers */ }
                    boolean known = requestLine != null && requestLine.startsWith("GET /api/session ");
                    byte[] body = (known ? mBody : "not found").getBytes(StandardCharsets.UTF_8);
                    StringBuilder head = new StringBuilder("HTTP/1.1 ").append(known ? mStatus : 404).append(" X\r\n")
                            .append("Content-Type: application/json\r\n")
                            .append("Content-Length: ").append(body.length).append("\r\n")
                            .append("Connection: close\r\n");
                    if (mLocation != null) head.append("Location: ").append(mLocation).append("\r\n");
                    OutputStream out = socket.getOutputStream();
                    out.write(head.append("\r\n").toString().getBytes(StandardCharsets.ISO_8859_1));
                    out.write(body);
                    out.flush();
                } catch (IOException e) {
                    // closed by stop(), or the client went away
                }
            }
        });
        thread.setDaemon(true);
        thread.start();
    }

    @After public void stop() throws Exception {
        mServer.close();
    }

    @Test public void aMonitorIsRecognised() {
        assertEquals(ServerCheck.Outcome.OK, ServerCheck.run(mOrigin).outcome);
        mBody = "{\"authenticated\":true}";
        assertEquals(ServerCheck.Outcome.OK, ServerCheck.run(mOrigin).outcome);
    }

    @Test public void otherAnswersAreNot() {
        mBody = "<html>hello</html>";
        assertEquals(ServerCheck.Outcome.NOT_A_MONITOR, ServerCheck.run(mOrigin).outcome);
        mBody = "{\"authenticated\":\"yes\"}";
        assertEquals(ServerCheck.Outcome.NOT_A_MONITOR, ServerCheck.run(mOrigin).outcome);
        mBody = "[]";
        assertEquals(ServerCheck.Outcome.NOT_A_MONITOR, ServerCheck.run(mOrigin).outcome);

        mStatus = 404;
        mBody = "{\"error\":\"Not found\"}";
        ServerCheck.Result notFound = ServerCheck.run(mOrigin);
        assertEquals(ServerCheck.Outcome.NOT_A_MONITOR, notFound.outcome);
        assertEquals("HTTP 404", notFound.detail);
    }

    @Test public void redirectsAreReportedNotFollowed() {
        mStatus = 302;
        mBody = "";
        mLocation = "https://www.example.com/api/session";
        ServerCheck.Result elsewhere = ServerCheck.run(mOrigin);
        assertEquals(ServerCheck.Outcome.REDIRECT, elsewhere.outcome);
        assertEquals("https://www.example.com", elsewhere.detail);

        mLocation = "/login";
        ServerCheck.Result relative = ServerCheck.run(mOrigin);
        assertEquals(ServerCheck.Outcome.REDIRECT, relative.outcome);
        assertNull(relative.detail);
    }

    @Test public void aClosedPortIsNoAnswer() throws Exception {
        int port;
        try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            port = socket.getLocalPort();
        }
        assertEquals(ServerCheck.Outcome.NO_ANSWER, ServerCheck.run("http://127.0.0.1:" + port).outcome);
    }

    @Test public void anUnknownNameIsReported() {
        // ".invalid" never resolves (RFC 2606).
        assertEquals(ServerCheck.Outcome.UNKNOWN_HOST, ServerCheck.run("https://monitor.invalid").outcome);
    }

    /** https asked of a server that has none: it answers in plain text where encryption was expected. */
    @Test public void anUnencryptedAnswerToHttpsIsToldApart() throws Exception {
        try (ServerSocket plain = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            Thread thread = new Thread(() -> {
                try (Socket socket = plain.accept()) {
                    OutputStream out = socket.getOutputStream();
                    out.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                            .getBytes(StandardCharsets.ISO_8859_1));
                    out.flush();
                    socket.getInputStream().read(new byte[4096]); // the greeting it could not read
                } catch (IOException e) {
                    // the client went away
                }
            });
            thread.setDaemon(true);
            thread.start();
            assertEquals(ServerCheck.Outcome.NOT_HTTPS,
                    ServerCheck.run("https://127.0.0.1:" + plain.getLocalPort()).outcome);
        }
    }

    /** What Android and the JDK throw, by the cause or the wording they use. */
    @Test public void secureConnectionFailuresAreSortedByWhatTheOwnerCanDo() {
        SSLException untrusted = new SSLHandshakeException("java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.");
        untrusted.initCause(new CertificateException(new CertPathValidatorException("Trust anchor for certification path not found.")));
        assertEquals(ServerCheck.Outcome.CERTIFICATE, ServerCheck.forTlsFailure(untrusted).outcome);
        assertEquals(ServerCheck.Outcome.CERTIFICATE,
                ServerCheck.forTlsFailure(new SSLPeerUnverifiedException("Hostname monitor.example.com not verified")).outcome);

        // Android, https to a plain http port, in the words of both its socket implementations;
        // and the JDK's words for the same.
        SSLException plainAndroid = new SSLHandshakeException("Handshake failed");
        plainAndroid.initCause(new SSLProtocolException("SSL handshake aborted: ssl=0x7b: Failure in SSL library, usually a protocol error\n"
                + "error:100000f7:SSL routines:OPENSSL_internal:WRONG_VERSION_NUMBER (external/boringssl/src/ssl/tls_record.cc:242 0x7b:0x00000000)"));
        assertEquals(ServerCheck.Outcome.NOT_HTTPS, ServerCheck.forTlsFailure(plainAndroid).outcome);
        assertEquals(ServerCheck.Outcome.NOT_HTTPS,
                ServerCheck.forTlsFailure(new SSLException("Unable to parse TLS packet header")).outcome);
        assertEquals(ServerCheck.Outcome.NOT_HTTPS,
                ServerCheck.forTlsFailure(new SSLException("Unsupported or unrecognized SSL message")).outcome);

        // Android 7 to 9 against a server that only speaks TLS 1.3.
        SSLException tooOld = new SSLHandshakeException("Handshake failed");
        tooOld.initCause(new SSLProtocolException("SSL handshake aborted: ssl=0x7b: Failure in SSL library, usually a protocol error\n"
                + "error:1000042e:SSL routines:OPENSSL_internal:TLSV1_ALERT_PROTOCOL_VERSION (external/boringssl/src/ssl/tls_record.cc:587 0x7b:0x00000001)"));
        ServerCheck.Result version = ServerCheck.forTlsFailure(tooOld);
        assertEquals(ServerCheck.Outcome.TLS, version.outcome);
        assertEquals("TLS version not supported", version.detail);

        ServerCheck.Result other = ServerCheck.forTlsFailure(new SSLHandshakeException("Remote host terminated the handshake\nmore"));
        assertEquals(ServerCheck.Outcome.TLS, other.outcome);
        assertEquals("Remote host terminated the handshake", other.detail);
    }

    @Test public void onlyABooleanCounts() {
        assertTrue(ServerCheck.looksLikeMonitor("{\"authenticated\":false}"));
        assertFalse(ServerCheck.looksLikeMonitor("{\"authenticated\":null}"));
        assertFalse(ServerCheck.looksLikeMonitor("{}"));
        assertFalse(ServerCheck.looksLikeMonitor(""));
    }
}
