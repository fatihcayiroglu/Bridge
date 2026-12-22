// server/lib/nodeDraining.ts
//
// X-P9-E: process-wide "this node is shutting down" flag. Set by lib/gracefulShutdown.ts at the signal and read by
// /health/ready, so the load balancer takes the node out of rotation before it stops accepting connections.
// One-way for the life of the process: a draining node never becomes ready again.

let draining = false;

export function markNodeDraining(): void { draining = true; }

export function isNodeDraining(): boolean { return draining; }

/** Tests only: the flag is otherwise never cleared. */
export function resetNodeDrainingForTests(): void { draining = false; }
