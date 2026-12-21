/** Who made a request: the web access-key holder or a named API token. */
export interface Caller {
  readonly adapter: "web" | "api";
  readonly senderId: string;
}

export const webCaller: Caller = { adapter: "web", senderId: "access-key holder" };
