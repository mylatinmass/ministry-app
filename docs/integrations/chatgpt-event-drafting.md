# Ministry Event Drafting MCP

The **Use AI** button opens Claude with a prefilled prompt containing the Ministry MCP URL and setup instructions. Ministry also copies the instructions to the clipboard when the browser permits it. It sends no current event details. The user chooses what to describe in the AI client.

## Setup

1. Run Ministry migration `20261210_01_ministry_mcp.sql` on the isolated Ministry database and grant the Ministry runtime role access to its tables.
2. The Vercel production deployment uses `https://ministry.mylatinmass.com` by default. For other deployments, configure `MINISTRY_MCP_ORIGIN` to the exact public HTTPS origin without a trailing slash. The MCP URL is `https://ministry.mylatinmass.com/api/mcp`.
3. In [Claude’s connector settings](https://support.claude.com/en/articles/11176164-get-started-with-custom-connectors-using-remote-mcp), choose **Customize → Connectors → Add → Custom → Web**. Use the MCP URL and choose **OAuth → Automatic registration (DCR)**. Claude Free supports one custom connector per account.
4. Super Admins approve users from a member’s **Account access** section with **Allow AI event drafting**. Super Admins have access through their role. Revoking approval deletes the user’s outstanding codes and tokens.
5. On the client’s first protected tool call, the user signs in to Ministry with their own account, chooses a ministry, and approves event drafting. If they change ministries, reconnect for the new ministry.

## Feature boundary

Ministry provides OAuth authorization-code flow with PKCE, public-client registration, resource and issuer discovery, a one-hour access token, and rotating refresh tokens. One consent authorizes `events:draft` for all active ministries the approved account administers. An approved user who administers no ministries can consent for one ministry they belong to. Existing connections keep their selected ministry until reauthorized. Ministry rechecks the account, approval, and ministry access on every tool call. Ministry accepts registrations and tokens only for Claude’s official OAuth callback at `https://claude.ai/api/mcp/auth_callback`.

The AI client can load the [event drafting guide](../../app/src/server/ai/event-drafting.md) and submit a structured event proposal. It never receives roster, contact, RSVP, or existing calendar data. A saved proposal expires after seven days. Its review link requires a Ministry session. The draft creator can see the draft while approved, and an authorized admin of the selected ministry can open the editable event form. The normal publishing endpoint verifies the admin’s permissions and consumes the proposal in the same transaction as event creation.

 | Purpose | Endpoint |
 | --- | --- |
 | Remote MCP | `/api/mcp` |
 | Protected resource metadata | `/.well-known/oauth-protected-resource/api/mcp` |
 | Authorization metadata | `/.well-known/oauth-authorization-server` |
 | Authorization consent | `/mcp/authorize` |
 | OAuth code exchange | `/api/mcp/oauth/token` |
 | Client registration | `/api/mcp/oauth/register` |

Future features should declare their own scopes, inputs, and tools. Event drafting cannot publish events or act outside the ministry selected during consent.
