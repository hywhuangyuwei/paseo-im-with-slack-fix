/** Pure argument parsing for the client `/slack` slash command. */
export interface SlackHandoffArgs {
  forceNew: boolean;
  connectionQuery?: string;
}

export function parseSlackHandoffArgs(rawArgs: string): SlackHandoffArgs {
  const tokens = rawArgs
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let forceNew = false;
  const rest: string[] = [];
  for (const token of tokens) {
    if (/^(?:new|--new)$/i.test(token)) {
      forceNew = true;
    } else {
      rest.push(token);
    }
  }
  const connectionQuery = rest.join(" ").trim();
  return connectionQuery ? { forceNew, connectionQuery } : { forceNew };
}
