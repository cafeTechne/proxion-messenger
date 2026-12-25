// Page entry. Shows the App Lock screen with only the modules it needs, then
// loads the rest of the app while the passphrase is typed. main.js waits for
// the lock to open before it reads anything stored (applock-gate.js).
import { appLockGate } from './applock-gate.js';

// The lock screen's modules go first; the app follows once it is on screen.
appLockGate().shown.then(() => import('./main.js')).catch(err => { console.error('Proxion failed to load', err); });
