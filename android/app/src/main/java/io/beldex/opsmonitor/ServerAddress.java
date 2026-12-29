package io.beldex.opsmonitor;

import java.net.IDN;
import java.net.InetAddress;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The address of a monitor, as typed by its owner, reduced to an origin ("https://monitor.example.com").
 *
 * The rules are those of the desktop app: https unless told otherwise, and plain http only for
 * addresses on this device or a private network (testing), where it needs an explicit confirmation.
 * No Android classes are used here, so the unit tests run on a plain JVM.
 */
public final class ServerAddress {

    public enum Problem { EMPTY, NOT_AN_ADDRESS, HTTPS_REQUIRED, AMBIGUOUS_NAME }

    public static final class InvalidAddressException extends Exception {
        public final Problem problem;

        InvalidAddressException(Problem problem) {
            super(problem.name());
            this.problem = problem;
        }
    }

    private static final Pattern SCHEME = Pattern.compile("^([A-Za-z][A-Za-z0-9+.-]*)://(.*)$");
    private static final Pattern HOST_NAME = Pattern.compile(
            "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$");
    private static final Pattern DOTTED_QUAD = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");
    private static final Pattern NUMERIC_LAST_LABEL = Pattern.compile("(^|.*\\.)(\\d+|0[xX][0-9a-fA-F]*)$");
    private static final Pattern IPV6_CHARS = Pattern.compile("^[0-9A-Fa-f:.]+$");
    private static final Pattern PORT = Pattern.compile("^\\d{1,5}$");
    private static final String[] LOCAL_SUFFIXES = {".localhost", ".local", ".lan", ".internal", ".home.arpa", ".test"};

    /** Scheme, host and port: "https://monitor.example.com", "http://192.168.1.20:8787", "http://[::1]:8787". */
    public final String origin;
    /** Lower-case ASCII host; an IPv6 address is given without brackets. */
    public final String host;
    /** False for plain http. */
    public final boolean encrypted;
    /** True for this device ("localhost", 127.0.0.1, ::1). */
    public final boolean loopback;
    /** True for this device and for private networks: the addresses that may use plain http. */
    public final boolean local;
    /** True when "http://" or "https://" was typed; false when the scheme was chosen here. */
    public final boolean schemeGiven;

    private ServerAddress(String origin, String host, boolean encrypted, boolean loopback, boolean local,
            boolean schemeGiven) {
        this.origin = origin;
        this.host = host;
        this.encrypted = encrypted;
        this.loopback = loopback;
        this.local = local;
        this.schemeGiven = schemeGiven;
    }

    public static ServerAddress parse(String input) throws InvalidAddressException {
        String raw = input == null ? "" : input.trim();
        if (raw.isEmpty()) throw new InvalidAddressException(Problem.EMPTY);
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c <= ' ' || c == 0x7f || c == '\\') throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
        }

        String scheme = null;
        String rest = raw;
        Matcher m = SCHEME.matcher(raw);
        if (m.matches()) {
            scheme = m.group(1).toLowerCase(Locale.ROOT);
            rest = m.group(2);
            if (!scheme.equals("https") && !scheme.equals("http")) throw new InvalidAddressException(Problem.HTTPS_REQUIRED);
        }

        // Only the origin matters: a path, query or fragment is dropped.
        int end = rest.length();
        for (char stop : new char[] {'/', '?', '#'}) {
            int i = rest.indexOf(stop);
            if (i >= 0 && i < end) end = i;
        }
        String authority = rest.substring(0, end);
        if (authority.isEmpty() || authority.indexOf('@') >= 0) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);

        String hostPart;
        String portPart = null;
        boolean ipv6 = authority.startsWith("[");
        if (ipv6) {
            int close = authority.indexOf(']');
            if (close < 0) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
            hostPart = authority.substring(1, close);
            String after = authority.substring(close + 1);
            if (!after.isEmpty()) {
                if (!after.startsWith(":")) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
                portPart = after.substring(1);
            }
        } else {
            int colon = authority.lastIndexOf(':');
            if (colon >= 0) {
                if (authority.indexOf(':') != colon) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
                hostPart = authority.substring(0, colon);
                portPart = authority.substring(colon + 1);
            } else {
                hostPart = authority;
            }
        }

        int port = -1;
        if (portPart != null) {
            if (!PORT.matcher(portPart).matches()) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
            port = Integer.parseInt(portPart);
            if (port < 1 || port > 65535) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
        }

        String host;
        boolean loopback;
        boolean local;
        if (ipv6) {
            byte[] bytes = ipv6Bytes(hostPart);
            host = hostPart.toLowerCase(Locale.ROOT);
            loopback = isLoopback(bytes);
            local = loopback || isPrivate(bytes);
        } else {
            host = asciiHost(hostPart);
            Matcher quad = DOTTED_QUAD.matcher(host);
            if (quad.matches()) {
                byte[] bytes = new byte[4];
                for (int i = 0; i < 4; i++) {
                    int part = Integer.parseInt(quad.group(i + 1));
                    if (part > 255) throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
                    bytes[i] = (byte) part;
                }
                host = (bytes[0] & 0xff) + "." + (bytes[1] & 0xff) + "." + (bytes[2] & 0xff) + "." + (bytes[3] & 0xff);
                loopback = isLoopback(bytes);
                local = loopback || isPrivate(bytes);
            } else if (NUMERIC_LAST_LABEL.matcher(host).matches()) {
                // "192.168.1", "2130706433", "0x7f.1": numbers browsers read as IP addresses in other notations.
                throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
            } else {
                loopback = host.equals("localhost") || host.endsWith(".localhost");
                local = loopback || hasLocalSuffix(host);
            }
        }

        // A monitor on this device (development, "adb reverse") has no certificate.
        boolean schemeGiven = scheme != null;
        if (scheme == null) scheme = loopback ? "http" : "https";
        boolean encrypted = scheme.equals("https");
        if (!encrypted && !local) throw new InvalidAddressException(Problem.HTTPS_REQUIRED);

        StringBuilder origin = new StringBuilder(scheme).append("://");
        if (ipv6) origin.append('[').append(host).append(']'); else origin.append(host);
        if (port != -1 && port != (encrypted ? 443 : 80)) origin.append(':').append(port);
        return new ServerAddress(origin.toString(), host, encrypted, loopback, local, schemeGiven);
    }

    /** True when both are valid addresses with the same scheme, host and port. */
    public static boolean sameOrigin(String a, String b) {
        try {
            return parse(a).origin.equals(parse(b).origin);
        } catch (InvalidAddressException e) {
            return false;
        }
    }

    private static String asciiHost(String hostPart) throws InvalidAddressException {
        String h = hostPart.endsWith(".") ? hostPart.substring(0, hostPart.length() - 1) : hostPart;
        if (isReadDifferentlyByBrowsers(h)) throw new InvalidAddressException(Problem.AMBIGUOUS_NAME);
        try {
            h = IDN.toASCII(h, IDN.USE_STD3_ASCII_RULES).toLowerCase(Locale.ROOT);
        } catch (IllegalArgumentException e) {
            throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
        }
        if (h.isEmpty() || h.length() > 253 || !HOST_NAME.matcher(h).matches()) {
            throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
        }
        return h;
    }

    /**
     * The conversion to ASCII used here (IDNA 2003) rewrites or drops four characters that browsers
     * (IDNA 2008) keep: sharp s becomes "ss", final sigma becomes sigma, and the two zero-width
     * joiners vanish. The name stored by the app would then be another one than the browser opens,
     * so a name with one of them has to be entered in its "xn--" form.
     */
    private static boolean isReadDifferentlyByBrowsers(String host) {
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            if (c == '\u00df' || c == '\u1e9e' || c == '\u03c2' || c == '\u200c' || c == '\u200d') return true;
        }
        return false;
    }

    private static byte[] ipv6Bytes(String literal) throws InvalidAddressException {
        // Only hex digits, colons and dots: never a name, so nothing is looked up on the network.
        if (literal.indexOf(':') < 0 || !IPV6_CHARS.matcher(literal).matches()) {
            throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
        }
        try {
            // Four bytes come back for an IPv4-mapped address such as ::ffff:10.0.0.1.
            return InetAddress.getByName(literal).getAddress();
        } catch (Exception e) {
            throw new InvalidAddressException(Problem.NOT_AN_ADDRESS);
        }
    }

    private static boolean isLoopback(byte[] a) {
        if (a.length == 4) return (a[0] & 0xff) == 127;
        for (int i = 0; i < 15; i++) if (a[i] != 0) return false;
        return a[15] == 1;
    }

    /** Private, carrier-grade NAT (used by mesh VPNs) and link-local ranges. */
    private static boolean isPrivate(byte[] a) {
        int b0 = a[0] & 0xff;
        int b1 = a[1] & 0xff;
        if (a.length == 4) {
            return b0 == 10
                    || (b0 == 172 && b1 >= 16 && b1 <= 31)
                    || (b0 == 192 && b1 == 168)
                    || (b0 == 169 && b1 == 254)
                    || (b0 == 100 && b1 >= 64 && b1 <= 127);
        }
        return (b0 & 0xfe) == 0xfc                    // fc00::/7 unique local
                || (b0 == 0xfe && (b1 & 0xc0) == 0x80); // fe80::/10 link-local
    }

    private static boolean hasLocalSuffix(String host) {
        for (String suffix : LOCAL_SUFFIXES) if (host.endsWith(suffix)) return true;
        return false;
    }
}
