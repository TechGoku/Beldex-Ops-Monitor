package io.beldex.opsmonitor;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Test;

public class ServerAddressTest {

    private static String origin(String input) throws Exception {
        return ServerAddress.parse(input).origin;
    }

    private static void rejected(String input, ServerAddress.Problem problem) {
        try {
            ServerAddress a = ServerAddress.parse(input);
            fail("accepted \"" + input + "\" as " + a.origin);
        } catch (ServerAddress.InvalidAddressException e) {
            assertEquals(input, problem, e.problem);
        }
    }

    @Test public void bareHostBecomesHttps() throws Exception {
        assertEquals("https://monitor.example.com", origin("monitor.example.com"));
        assertEquals("https://monitor.example.com", origin("  Monitor.Example.COM.  "));
        assertTrue(ServerAddress.parse("monitor.example.com").encrypted);
    }

    @Test public void pathQueryAndFragmentAreDropped() throws Exception {
        assertEquals("https://monitor.example.com", origin("https://monitor.example.com/"));
        assertEquals("https://monitor.example.com", origin("https://monitor.example.com/#/alerts"));
        assertEquals("https://monitor.example.com", origin("HTTPS://monitor.example.com/a/b?c=d#e"));
        assertEquals("https://monitor.example.com", origin("monitor.example.com?x=1"));
    }

    @Test public void portsAreKeptUnlessDefault() throws Exception {
        assertEquals("https://monitor.example.com:8443", origin("monitor.example.com:8443"));
        assertEquals("https://monitor.example.com", origin("https://monitor.example.com:443"));
        assertEquals("http://localhost", origin("http://localhost:80"));
        assertEquals("https://monitor.example.com:80", origin("https://monitor.example.com:80"));
    }

    @Test public void loopbackDefaultsToHttp() throws Exception {
        assertEquals("http://localhost:8787", origin("localhost:8787"));
        assertEquals("http://127.0.0.1:8787", origin("127.0.0.1:8787"));
        assertEquals("http://[::1]:8787", origin("[::1]:8787"));
        assertEquals("https://localhost:8787", origin("https://localhost:8787"));
        ServerAddress a = ServerAddress.parse("localhost:8787");
        assertFalse(a.encrypted);
        assertTrue(a.loopback);
    }

    @Test public void httpIsAcceptedOnlyForPrivateAddresses() throws Exception {
        assertEquals("http://192.168.1.20:8787", origin("http://192.168.1.20:8787"));
        assertEquals("http://10.0.2.2:8787", origin("http://10.0.2.2:8787"));
        assertEquals("http://172.16.0.9", origin("http://172.16.0.9"));
        assertEquals("http://100.100.1.2:8787", origin("http://100.100.1.2:8787"));
        assertEquals("http://nas.local:8787", origin("http://nas.local:8787"));
        assertEquals("http://[fd12:3456::1]:8787", origin("http://[FD12:3456::1]:8787"));
        assertFalse(ServerAddress.parse("http://192.168.1.20:8787").loopback);

        rejected("http://monitor.example.com", ServerAddress.Problem.HTTPS_REQUIRED);
        rejected("http://8.8.8.8", ServerAddress.Problem.HTTPS_REQUIRED);
        rejected("http://172.32.0.1", ServerAddress.Problem.HTTPS_REQUIRED);
        rejected("http://100.128.0.1", ServerAddress.Problem.HTTPS_REQUIRED);
        rejected("http://[2001:db8::1]", ServerAddress.Problem.HTTPS_REQUIRED);
        rejected("http://notlocal.example", ServerAddress.Problem.HTTPS_REQUIRED);
        rejected("ftp://monitor.example.com", ServerAddress.Problem.HTTPS_REQUIRED);
    }

    @Test public void privateAddressesStillDefaultToHttps() throws Exception {
        assertEquals("https://192.168.1.20:8787", origin("192.168.1.20:8787"));
    }

    @Test public void internationalNamesBecomePunycode() throws Exception {
        assertEquals("https://xn--mnchen-3ya.example", origin("münchen.example"));
    }

    @Test public void nonsenseIsRejected() {
        rejected("", ServerAddress.Problem.EMPTY);
        rejected("   ", ServerAddress.Problem.EMPTY);
        rejected(null, ServerAddress.Problem.EMPTY);
        rejected("https://", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("my monitor", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("https://user:pass@monitor.example.com", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("https://monitor.example.com@evil.example", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("https://monitor.example.com\\@evil.example", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("monitor.example.com:port", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("monitor.example.com:0", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("monitor.example.com:70000", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("monitor.example.com:", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("-bad-.example.com", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("under_score.example.com", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("::1", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("[::1", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("[localhost]", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("256.1.1.1", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("192.168.1", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("2130706433", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("http://0x7f.1", ServerAddress.Problem.NOT_AN_ADDRESS);
        rejected("javascript:alert(1)", ServerAddress.Problem.NOT_AN_ADDRESS);
    }

    @Test public void sameOriginComparesNormalisedAddresses() {
        assertTrue(ServerAddress.sameOrigin("https://monitor.example.com/#/alerts", "MONITOR.example.com:443"));
        assertFalse(ServerAddress.sameOrigin("https://monitor.example.com", "https://monitor.example.com:8443"));
        assertFalse(ServerAddress.sameOrigin("https://monitor.example.com", "https://other.example.com"));
        assertFalse(ServerAddress.sameOrigin("https://monitor.example.com", "nonsense address"));
    }
}
