// server/socket/experimentalFeatures.ts
//
// Features that are off by default until they are accepted. A client offers one only after the server it is connected
// to has announced it, so a feature that is off is not promoted anywhere; every handler still checks its own switch.
//   · Controller Pass: stays off until it has been accepted on physical devices and in real games AND an independent
//     security review is complete (docs/p7-p10-offline/CONTROLLER-PASS-LIMITATIONS.md).
//   · Social world: stays off until the owner accepts it.

import type { HandlerSocket } from './handler-contracts';
import { controllerPassEnabled } from './handlers/controller-pass';
import { socialWorldEnabled } from './handlers/social-world';

/** Sent once per connection, after every handler is registered; nothing is sent while all of them are off. */
export function announceExperimentalFeatures(socket: Pick<HandlerSocket, 'emit'>): void {
  const features = { controllerPass: controllerPassEnabled(), socialWorld: socialWorldEnabled() };
  if (features.controllerPass || features.socialWorld) socket.emit('features:experimental', features);
}
