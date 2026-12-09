/** Texts the router itself writes (error bodies returned to the client). Plain English, no secrets. */
export const RouterMessage = {
  Forbidden: "The cca router only accepts local connections from clients without an Origin header.",
  RelativePathsOnly: "The cca router only accepts relative request paths.",
  UpstreamUnreachable: "The cca router could not reach Anthropic.",
  Internal: "Internal error in the cca router.",
} as const;
