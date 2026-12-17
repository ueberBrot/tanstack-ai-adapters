/** A request that the network rules of a sandbox refused. */
export interface BlockedRequest {
  /** The `id` of the sandbox whose command sent the request. */
  readonly sandboxId: string;
  /** The host name or IP address that the command asked for, without brackets. */
  readonly host: string;
  /** The port that the command asked for. */
  readonly port: number;
  /** Why the request was refused. */
  readonly reason: string;
}
