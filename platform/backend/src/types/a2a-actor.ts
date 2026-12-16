export type A2AOAuthExecution = {
  tokenId: string;
  clientId: string;
  serviceAccountId?: string;
};

export interface A2AActor {
  id: string;
  kind:
    | "user"
    | "team"
    | "organization"
    | "oauthClient"
    | "serviceAccount"
    | "system";
  organizationId: string;
  oauthExecution?: A2AOAuthExecution;
  /**
   * The OAuth client whose token authenticated the request, whether the token
   * is the application's own or bound to a user. Its settings choose how the
   * run is traced; it never changes who the run acts as.
   */
  oauthClientId?: string;
}
