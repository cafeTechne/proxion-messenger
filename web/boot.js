// Page entry. Shows the App Lock screen with only the modules it needs, then
// loads the rest of the app while the passphrase is typed. main.js waits for
// the lock to open before it reads anything stored (applock-gate.js).
import { appLockGate } from './applock-gate.js';
import { hasPendingSignIn } from './signin-storage.js';

// A reload of a signed-in web app goes to the provider and back. Do that first,
// so the passphrase is asked for once. A slow provider does not hold the lock
// screen back for long.
const signedIn = hasPendingSignIn()
    ? Promise.race([
        import('./auth.js').then(auth => auth.resumeSignIn()),
        new Promise(resolve => setTimeout(resolve, 8000)),
    ]).catch(err => { console.warn('Sign-in could not be resumed', err); })
    : Promise.resolve();

// The lock screen's modules go first; the app follows once it is on screen.
signedIn.then(() => appLockGate().shown).then(() => import('./main.js'))
    .then(() => { window.proxionLoaded = true; })   // sw-register.js reads this
    .catch(err => { console.error('Proxion failed to load', err); });
