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

    @Test public void onlyABooleanCounts() {
        assertTrue(ServerCheck.looksLikeMonitor("{\"authenticated\":false}"));
        assertFalse(ServerCheck.looksLikeMonitor("{\"authenticated\":null}"));
        assertFalse(ServerCheck.looksLikeMonitor("{}"));
        assertFalse(ServerCheck.looksLikeMonitor(""));
    }
}
