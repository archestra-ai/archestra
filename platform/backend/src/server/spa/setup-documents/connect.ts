/**
 * Where setup starts, for an agent that reads this before it has any
 * credential: the Connect page, where the user gets the `archestra` app. The
 * app signs in with one approval in the browser and connects the agents it
 * finds on the computer. The agent itself runs nothing.
 */
export function connectDocument(origin: string): string {
  return `# Connect This Client

Setup for ${origin} starts from its Connect page, not from this file.
Ask the user to open ${origin}/connection and get the app from there. The app
runs on their computer, asks them to approve one sign-in in the browser, and
then connects the agents it finds on that computer by itself.

Do not run the app or an installer, and do not change any configuration from
this file.
`;
}
