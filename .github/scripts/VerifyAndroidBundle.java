import java.io.OutputStream;
import java.security.CodeSigner;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Locale;
import java.util.jar.JarFile;

class VerifyAndroidBundle {
    static boolean isSigningMetadata(String name) {
        String upper = name.toUpperCase(Locale.ROOT);
        if (!upper.startsWith("META-INF/") || upper.indexOf('/', "META-INF/".length()) >= 0) return false;
        String file = upper.substring("META-INF/".length());
        return file.equals("MANIFEST.MF") || file.endsWith(".SF") || file.endsWith(".RSA")
            || file.endsWith(".DSA") || file.endsWith(".EC") || file.startsWith("SIG-");
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 2) throw new IllegalArgumentException("Supply an Android bundle and the upload certificate SHA-256.");
        String fingerprint = args[1].replace(":", "").toLowerCase(Locale.ROOT);
        if (!fingerprint.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("Invalid upload certificate SHA-256.");
        var digest = MessageDigest.getInstance("SHA-256");
        var hex = HexFormat.of();

        try (var bundle = new JarFile(args[0], true)) {
            if (bundle.getJarEntry("BundleConfig.pb") == null || bundle.getJarEntry("base/manifest/AndroidManifest.xml") == null)
                throw new SecurityException("The archive lacks Android App Bundle metadata.");

            int verified = 0;
            var entries = bundle.entries();
            while (entries.hasMoreElements()) {
                var entry = entries.nextElement();
                if (entry.isDirectory() || isSigningMetadata(entry.getName())) continue;
                // Reading the whole entry checks its signed digest before the JDK exposes its signers.
                try (var content = bundle.getInputStream(entry)) {
                    content.transferTo(OutputStream.nullOutputStream());
                }
                CodeSigner[] signers = entry.getCodeSigners();
                if (signers == null || signers.length != 1)
                    throw new SecurityException("Expected one verified signer for " + entry.getName());
                var certificate = signers[0].getSignerCertPath().getCertificates().get(0);
                if (!hex.formatHex(digest.digest(certificate.getEncoded())).equals(fingerprint))
                    throw new SecurityException("Unexpected upload certificate for " + entry.getName());
                verified++;
            }
            System.out.printf("Verified %d entries against the Android upload certificate.%n", verified);
        }
    }
}
