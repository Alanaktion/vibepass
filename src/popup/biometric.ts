import { useEffect, useState } from 'preact/hooks';

/** Whether this browser and device can unlock Vibepass with Touch ID or Windows Hello. */
export interface BiometricSupport {
  available: boolean;
  /** What to call it here: "Touch ID", "Windows Hello", or "biometrics". */
  label: string;
}

function platformLabel(): string {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform ?? navigator.platform).toLowerCase();
  if (platform.includes('mac')) return 'Touch ID';
  if (platform.includes('win')) return 'Windows Hello';
  return 'biometrics';
}

/**
 * Needs a platform authenticator that does the WebAuthn PRF extension. The passkey is made for
 * the vault server's domain (see unlockRpId); Firefox 150+ allows that from an extension, and
 * the worker explains when the server has no domain name.
 */
export async function biometricSupport(): Promise<BiometricSupport> {
  const label = platformLabel();
  const no = { available: false, label };
  if (typeof PublicKeyCredential === 'undefined') return no;
  try {
    if (!(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) return no;
    if (typeof PublicKeyCredential.getClientCapabilities === 'function') {
      const caps = (await PublicKeyCredential.getClientCapabilities()) as Record<
        string,
        boolean | undefined
      >;
      if (caps['extension:prf'] === false) return no;
    }
    return { available: true, label };
  } catch {
    return no;
  }
}

/** The support check, as a hook; unavailable until the check answers. */
export function useBiometricSupport(): BiometricSupport {
  const [support, setSupport] = useState<BiometricSupport>({ available: false, label: '' });
  useEffect(() => {
    let live = true;
    void biometricSupport().then((s) => {
      if (live) setSupport(s);
    });
    return () => {
      live = false;
    };
  }, []);
  return support;
}
