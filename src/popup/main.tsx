import { PasskeyVerification } from './PasskeyVerification';
import { BiometricWindow } from './BiometricWindow';
import { render } from 'preact';
import { App } from './App';
import { startPopupSession } from './session';
import { isFullView } from './surface';

const params = new URLSearchParams(location.search);
const verification = params.get('verify');
const biometric = params.get('biometric');
if (!verification && !biometric) startPopupSession();
// The full view (issue #15) fills the tab instead of the popup's fixed size.
// So do the small windows, which size themselves (see windows.create in the worker).
if (isFullView() || verification || biometric) document.documentElement.classList.add('full');
const root = document.getElementById('app');
if (root) {
  render(
    verification ? (
      <PasskeyVerification id={verification} />
    ) : biometric ? (
      <BiometricWindow id={biometric} />
    ) : (
      <App />
    ),
    root,
  );
}
