import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { saveCredentials, peekIdentity } from './store.js';
import { revokeCredentialsForReplacedSession } from './mcp-credential.js';
import { API_KEY_ENV_VAR, envApiKey } from '../config/env-vars.js';
import { AuthError, NetworkError, UnexpectedError, ValidationError } from '../output/error.js';
import { addExamples } from '../output/help.js';
import { c, icon } from '../output/color.js';
import { displayEmail } from '../output/mask.js';
import { cliCommandPrefix } from '../output/cli-self.js';
import { isValidPublicId } from '../lib/publicId.js';
import { getPendingLoginFile, safeWriteFileSync } from '../storage/path.js';
import {
  getEffectiveApiUrl,
  getBootstrapApiUrl,
  getBootstrapEnv,
  setPersistedEnv,
  getEffectiveWorkosClientId,
} from '../config/env-profiles.js';
import { posthogAliasAndIdentify } from '../observability/posthog.js';
import { parseSandboxSessions, type WhatsAppSandboxSession } from '../api/sandbox-session.js';
import { maybeSetupAgents } from '../commands/agent.js';
import { isNetworkFailure, timedFetch, readBody } from '../api/timed-fetch.js';

// --- bootstrap-code exchange DTO ---
// Mirrors backend/src/auth/bootstrap/dto/exchange-bootstrap.dto.ts (Wave 1
// locked contract). The CLI does not import from the backend — the DTO is
// re-declared here verbatim so drift is caught by integration tests.
interface ExchangeBootstrapResponseDto {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch SECONDS
  workspace: {
    id: string; // ws_<8> publicId
    name: string;
  };
  user: {
    publicId: string; // usr_<8>
    email: string;
  };
}

// --- Types used by the post-login wizard ---
interface Workspace {
  id: string;
  name: string;
  role?: string;
  slug?: string;
  organizationPublicId?: string;
  organizationName?: string;
}


export interface WizardOpts {
  /** Skip sandbox session picker; use this phone (creates it if missing). */
  phone?: string;
  /** AIT-831: offer only this organization's workspaces (org_ id or name). */
  organization?: string;
  /** Non-interactive action selector (integration-test hook). */
  next?: 'sandbox' | 'channels' | 'exit';
  /** Emit a final JSON completion payload instead of human-friendly logs. */
  json?: boolean;
}

async function pollForTokens(opts: {
  clientId: string;
  deviceCode: string;
  expiresIn: number;
  interval: number;
}): Promise<void> {
  const deadline = Date.now() + opts.expiresIn * 1000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, opts.interval * 1000));

    // Bounded per poll: the loop's own deadline only advances between
    // requests, so one wedged request would outlive it (AIT-540).
    let res: Response;
    try {
      res = await timedFetch('https://api.workos.com/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: opts.deviceCode,
          client_id: opts.clientId,
        }),
      });
    } catch (err) {
      if (isNetworkFailure(err)) {
        const { describeFetchError } = await import('../api/client.js');
        throw new NetworkError(
          `Could not reach the sign-in service (api.workos.com): ${describeFetchError(err)}. Check your internet connection or try again later.`,
        );
      }
      throw err;
    }

    if (res.ok) {
      const data = await readBody(res.json(), 'Lost the connection to the sign-in service. Try again.');
      // AIT-652: never revoke the old session or write the store off a 2xx
      // that carries no tokens; that is a sign-in service contract break.
      if (typeof data?.access_token !== 'string' || data.access_token === '' ||
          typeof data?.refresh_token !== 'string' || data.refresh_token === '') {
        const malformed = new UnexpectedError('Login failed: the sign-in service returned no session. Try again.', 'WORKOS_DEVICE_TOKEN_MALFORMED');
        malformed.exitCode = 4;
        throw malformed;
      }
      // BEFORE saveCredentials: revoking authenticates as the session that
      // minted the key, and a login replaces the session. `login --code`
      // supports switching accounts without a logout, so without this the old
      // account's key stays live and every client keeps using it.
      await revokeCredentialsForReplacedSession();
      await saveCredentials({
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Math.floor(Date.now() / 1000) + 900,
        allOrganizations: true,
      });
      // alias machineId → workosSub once per (machine, user) and
      // emit cli_logged_in. Fail-open: a posthog hiccup must never block the
      // login UX. Pass email + name so the PostHog Person profile shows the
      // human identity for CLI events.
      const u = data.user ?? {};
      const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ');
      await posthogAliasAndIdentify({
        jwt: data.access_token,
        loginMethod: 'device',
        email: u.email,
        name: fullName.length > 0 ? fullName : undefined,
      });
      // Agent setup does NOT happen here. The device-code grant issues a
      // user-scoped token with no org claim, and the mint needs one — so a
      // setup at this point silently configures Cursor with no credential.
      // runWizard does it after rescopeWorkspaceToken.
      console.log(`\n${c.success(icon.success)} Logged in successfully\n`);
      return;
    }

    // The fallback is for a non-JSON error body only. A dropped connection
    // must keep its identity: swallowing it here reported "Login failed:
    // unknown error" for what was a network problem (AIT-540). The success
    // read above already propagates transport failures, so this matches it.
    const err = await readBody(
      res.json(),
      'Lost the connection to the sign-in service. Try again.',
    ).catch((e: unknown) => {
      if (e instanceof NetworkError) throw e;
      return {} as { error?: string; error_description?: string };
    });
    if (err.error === 'authorization_pending') {
      continue;
    }
    if (err.error === 'slow_down') {
      opts.interval += 5;
      continue;
    }

    // The user declined or let the code lapse: an auth state.
    if (err.error === 'access_denied' || err.error === 'expired_token') {
      throw new AuthError('Login failed: ' + (err.error_description ?? err.error));
    }
    // AIT-652: anything else (5xx, unknown grant error) is a sign-in service
    // fault; sev2 so it reaches Sentry. Exit code stays 4 (auth tier).
    const failed = new UnexpectedError(
      'Login failed: ' + (err.error_description ?? err.error ?? 'unknown error'),
      'WORKOS_DEVICE_TOKEN_FAILED',
    );
    failed.exitCode = 4;
    throw failed;
  }

  throw new AuthError(`Login timed out. Try again: ${cliCommandPrefix()} login`);
}

/** The workspaces of one organization, named by org_ id or name. */
function inOrganization(workspaces: Workspace[], wanted: string): Workspace[] {
  const name = wanted.trim().toLowerCase();
  const found = workspaces.filter(
    (w) => w.organizationPublicId === wanted || w.organizationName?.trim().toLowerCase() === name,
  );
  const ids = [...new Set(found.map((w) => w.organizationPublicId))];
  if (ids.length === 0) {
    const yours = [...new Set(workspaces.map((w) => w.organizationName).filter(Boolean))];
    throw new ValidationError(
      `Signed in, but you have no workspace in an organization "${wanted}". Yours: ${yours.join(', ')}. ` +
        `Pick one with: ${cliCommandPrefix()} workspace use <name>`,
    );
  }
  if (ids.length > 1) {
    throw new ValidationError(
      `Signed in, but several of your organizations are named "${wanted}". Pass --org with an id: ${ids.join(', ')}`,
    );
  }
  return found;
}

/**
 * Post-login wizard. Directly dispatched (never via subprocess) after
 * pollForTokens succeeds.
 *
 * 1. Fetch workspaces → single silent-select OR multi-select picker.
 * 2. Persist active workspace + refresh JWT for picked org.
 * 3. Non-interactive "Next steps" guide (or honor --next/--phone/--json).
 *
 * The previous interactive "What next?" picker was removed because picking
 * "Start sandbox" created a fresh pending_activation session and immediately
 * tried to listen, which the backend rejects.
 */
export async function runWizard(opts: WizardOpts = {}): Promise<void> {
  const { apiClient, rescopeWorkspaceToken } = await import('../api/client.js');
  const { writeWorkspaceConfig, readWorkspaceConfig } = await import('../commands/workspace.js');
  const { select } = await import('@inquirer/prompts');

  // Step 1 — workspace resolution.
  let workspaces = (await apiClient('/workspaces')) as Workspace[];
  if (opts.organization) workspaces = inOrganization(workspaces, opts.organization);

  if (workspaces.length === 0) {
    console.log(
      `${c.warn('!')} You aren't a member of any workspace yet. Run: ${c.dim(
        `${cliCommandPrefix()} workspace new <name>`,
      )}`,
    );
    // No org means no credential to mint, but the server URL is still worth
    // writing: the clients that resolve their token per request pick one up as
    // soon as there is a workspace.
    await maybeSetupAgents();
    return;
  }

  let activeWorkspaceId: string;
  let activeWorkspaceName: string;

  // Honor an already-active workspace (from prior `workspace use` or an
  // integration-test seed). This keeps the wizard idempotent across repeat
  // logins — users don't re-pick on every `hookmyapp login`.
  const existing = readWorkspaceConfig();
  const preselected = existing.activeWorkspaceId
    ? workspaces.find((w) => w.id === existing.activeWorkspaceId)
    : undefined;

  if (preselected) {
    activeWorkspaceId = preselected.id;
    activeWorkspaceName = preselected.name;
    console.log(
      `${c.success(icon.success)} Using workspace: ${c.dim(activeWorkspaceName)}`,
    );
  } else if (workspaces.length === 1) {
    const only = workspaces[0];
    activeWorkspaceId = only.id;
    activeWorkspaceName = only.name;
    writeWorkspaceConfig({
      activeWorkspaceId,
      activeWorkspaceSlug: activeWorkspaceName,
    });
    console.log(
      `${c.success(icon.success)} Logged in to workspace: ${c.dim(activeWorkspaceName)}`,
    );
  } else {
    const chosen = (await select<Workspace>({
      message: 'Choose a workspace',
      choices: workspaces.map((w) => ({
        name: `${w.name}${w.role ? c.dim(` (${w.role})`) : ''}`,
        value: w,
      })),
    })) as Workspace;
    activeWorkspaceId = chosen.id;
    activeWorkspaceName = chosen.name;
    writeWorkspaceConfig({
      activeWorkspaceId,
      activeWorkspaceSlug: activeWorkspaceName,
    });
  }

  // Re-scope JWT so it carries the picked org's context (role + org_id
  // claims), via the backend (AIT-182). Device-code grant issues a
  // user-scoped token; without this step, workspace-admin endpoints 403
  // even for actual admins.
  try {
    await rescopeWorkspaceToken(activeWorkspaceId);
  } catch {
    // non-fatal: next apiClient call will surface auth errors
  }

  // Configure the coding agents HERE, not at the point the session was saved.
  // The mint needs the org claim rescopeWorkspaceToken just added; before it,
  // a multi-workspace account cannot mint at all and Cursor — which needs the
  // token written into its config — ends up with no credential and nothing
  // that retries. Ahead of every early return below, so --json and --next
  // paths configure too.
  await maybeSetupAgents();

  // Step 2 — non-interactive next steps.
  //
  // Explicit escape hatches (scripts / integration tests) take precedence.
  if (opts.next === 'sandbox') {
    await runSandboxFlow({ phone: opts.phone, json: opts.json });
    return;
  }
  if (opts.next === 'channels') {
    await runChannelsConnectFlow();
    return;
  }

  // --phone (without --next) preserves the legacy "auto-sandbox on phone"
  // behavior some scripts rely on.
  if (opts.phone) {
    await runSandboxFlow({ phone: opts.phone, json: opts.json });
    return;
  }

  if (opts.json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        workspaceId: activeWorkspaceId,
        next: 'exit',
      }) + '\n',
    );
    return;
  }

  if (opts.next === 'exit') return;

  // Human-mode: the "✓ Logged in to workspace: <name>" line already printed
  // above is the user-facing confirmation. Add a single hint pointing at
  // --help so new users have an obvious next move.
  console.log(`  ${c.dim('Run `' + cliCommandPrefix() + ' --help` for commands')}`);
}

/**
 * Sandbox sub-flow. Invoked by the wizard when the user passes
 * `hookmyapp login --next sandbox` (or `--phone <e164>` without `--next`).
 *
 * The bind-code model — session creation is phone-initiated (user
 * sends a bind code from their WhatsApp into the env's sandbox number —
 * staging IL or prod US, per env-profiles.ts), NOT CLI-flag-initiated.
 * The wizard therefore no longer offers a
 * "create from phone" path; that's what `hookmyapp sandbox start` does,
 * and we delegate to it directly.
 *
 * 0 sessions → runSandboxStart (prints bind code + QR + polls; on poll success,
 *              runSandboxListenFlow starts automatically because `--listen` is true).
 * 1 session  → direct listen (matches the "single active session" fast-path
 *              from an older CLI — preserved so repeated logins don't
 *              force the user through bind flow again).
 * N sessions → picker (no "+ Create new" — bind flow handles that; the
 *              picker is purely for choosing which ALREADY-bound phone to
 *              listen on).
 * --phone    → authoritative match on existing sessions. If present, listen.
 *              If not, surface a ValidationError pointing at sandbox start;
 *              the wizard does not try to bind a specific phone because
 *              binding is inbound-message-driven, not CLI-driven.
 */
export async function runSandboxFlow(
  opts: { phone?: string; json?: boolean } = {},
): Promise<void> {
  const { apiClient } = await import('../api/client.js');
  const { readWorkspaceConfig } = await import('../commands/workspace.js');
  const { select } = await import('@inquirer/prompts');

  const config = readWorkspaceConfig();
  const workspaceId = config.activeWorkspaceId;
  if (!workspaceId) {
    throw new ValidationError(
      `No active workspace. Run: ${cliCommandPrefix()} workspace use <name>`,
    );
  }

  const dto = await apiClient('/sandbox/sessions?active=true', {
    method: 'GET',
    workspaceId,
  });
  const allSessions = parseSandboxSessions(dto);
  // `login --next sandbox --phone +X` legacy path: WA-only by definition. An IG
  // session cannot fall into this code path even if one exists, because the
  // matching field doesn't apply. Filter explicitly so the intent is grep-able.
  const sessions = allSessions.filter(
    (s): s is WhatsAppSandboxSession => s.type === 'whatsapp',
  );

  // --phone is authoritative: match against existing active sessions only.
  // we do NOT POST /sandbox/sessions here (endpoint deleted);
  // binding is phone-initiated via an inbound WhatsApp message matching
  // the user's bind code, which the dedicated `sandbox start` command
  // drives.
  if (opts.phone) {
    const normalized = opts.phone.replace(/^\+/, '');
    const match = sessions.find(
      (s) => s.whatsappPhone.replace(/^\+/, '') === normalized,
    );
    if (match) {
      await startListen(match, workspaceId, opts.json);
      return;
    }
    throw new ValidationError(
      `No active sandbox session for ${opts.phone}. Run ` +
        `\`${cliCommandPrefix()} sandbox start\` and bind your phone first.`,
    );
  }

  // --json mode cannot prompt; require an explicit --phone.
  if (opts.json) {
    throw new ValidationError(
      'In --json mode, pass --phone <e164> to select an existing sandbox session.',
    );
  }

  if (sessions.length === 0) {
    // No active sessions — delegate to the bind-code flow. runSandboxStart
    // prints the bind code + QR, polls, and (with --listen) chains into
    // runSandboxListenFlow so the final UX is identical to the legacy
    // "create + listen" single step.
    const { runSandboxStart } = await import('../commands/sandbox/start.js');
    await runSandboxStart({ listen: true, json: opts.json });
    return;
  }

  if (sessions.length === 1) {
    await startListen(sessions[0], workspaceId, opts.json);
    return;
  }

  // N sessions → picker over existing active sessions. No "+ Create new"
  // sentinel — binding is inbound-message-driven; if the user wants to
  // bind another phone they run `hookmyapp sandbox start` directly.
  const choice = (await select<WhatsAppSandboxSession>({
    message: 'Select a sandbox session',
    choices: sessions.map((s) => ({
      name: `+${s.whatsappPhone.replace(/^\+/, '')} (${s.status})`,
      value: s,
    })),
  })) as WhatsAppSandboxSession;

  await startListen(choice, workspaceId, opts.json);
}

async function startListen(
  session: WhatsAppSandboxSession,
  workspaceId: string,
  _json?: boolean,
): Promise<void> {
  // IMPORTANT: direct function import — NEVER subprocess spawn.
  const { runSandboxListenFlow } = await import('../commands/sandbox-listen/index.js');
  const fullSession: WhatsAppSandboxSession = {
    ...session,
    workspaceId: session.workspaceId ?? workspaceId,
  };
  await runSandboxListenFlow(fullSession);
}

async function runChannelsConnectFlow(): Promise<void> {
  // D6 — OAuth requires a TTY (interactive prompt + browser launch). Fail
  // early in non-interactive contexts. The hint intentionally does NOT
  // recommend `hookmyapp channels connect` — that command also refuses
  // non-TTY for the same reason.
  const isTty = Boolean(process.stdout.isTTY);
  if (!isTty) {
    throw new ValidationError(
      'login --next channels requires an interactive terminal (OAuth needs a browser). ' +
        'Re-run from a TTY, or call the backend API directly for programmatic channel creation.',
      'CONNECT_REQUIRES_TTY',
    );
  }
  // Direct function import — never subprocess spawn. Lazy import breaks the
  // index.ts → commands/channels.ts → auth/login.ts cycle.
  const { runChannelsConnect } = await import('../commands/channels.js');
  await runChannelsConnect({}); // bare → interactive prompt in TTY
}

/**
 * Bootstrap-code exchange branch. Invoked when the user (or their
 * AI) runs `hookmyapp login --code hma_boot_<32>`. Bypasses the WorkOS device
 * flow entirely — zero browser interaction, zero polling — then re-enters
 * runWizard so the rest of the CLI (active workspace, --phone/--next hooks,
 * JSON output shape) behaves identically to a browser login.
 *
 * Flow:
 *   1. peekIdentity() BEFORE overwrite — needed for the "was:" diff.
 *   2. POST /auth/bootstrap/exchange (unauthenticated @Public route).
 *   3. saveCredentials + writeWorkspaceConfig — same shape the device-flow
 *      wizard writes, so downstream api calls work unchanged.
 *   4. Print "Replaced previous session (was: ...)" if prior identity differs.
 *   5. Print "Logged in as ..." — stable contract the AI matches against.
 *   6. runWizard — preselected-workspace path short-circuits the picker.
 *
 * Errors flow through mapApiError → the CLI error hierarchy pins exit codes.
 */
export async function runBootstrapCodeExchange(
  code: string,
  opts: { phone?: string; next?: 'sandbox' | 'channels' | 'exit'; json?: boolean },
): Promise<void> {
  const { mapApiError, isNetworkFailure } = await import('../api/client.js');
  const { writeWorkspaceConfig } = await import('../commands/workspace.js');

  const prior = await peekIdentity();

  // Bootstrap codes are backend-specific. Resolve the target ignoring any
  // persisted `config.json` env so a stale `config set env staging` can't
  // redirect a production-minted code (see getBootstrapApiUrl). Only an
  // explicit --env / HOOKMYAPP_ENV / HOOKMYAPP_API_URL override is honored.
  const baseUrl = getBootstrapApiUrl();
  let res: Response;
  try {
    res = await timedFetch(`${baseUrl}/auth/bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
  } catch (err) {
    if (isNetworkFailure(err)) {
      const { describeFetchError } = await import('../api/client.js');
      throw new NetworkError(
        `Could not connect to HookMyApp API (${new URL(baseUrl).host}): ${describeFetchError(err)}. Check your internet connection or try again later.`,
      );
    }
    throw err;
  }
  if (!res.ok) throw await mapApiError(res);

  // The bootstrap code is one-time and may already be spent, so a stalled
  // body must read as retryable network trouble, not UNKNOWN_ERROR.
  const data = (await readBody(
    res.json(),
    `Lost the connection to HookMyApp API (${new URL(baseUrl).host}) while reading the response. Try again.`,
  )) as ExchangeBootstrapResponseDto;

  // See the device flow above: revoke the outgoing session's key while its
  // credentials can still authenticate the request.
  await revokeCredentialsForReplacedSession();
  await saveCredentials({
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt: data.expiresAt,
    allOrganizations: true,
  });

  // Pin the session to the backend the code was exchanged against. The
  // exchange above ignores any persisted `config.json` env (getBootstrapApiUrl
  // forces production unless --env/HOOKMYAPP_ENV overrides), but the wizard's
  // `/workspaces` call and every future command resolve via getEffectiveApiUrl,
  // which DOES honor the persisted env. Without persisting here, a stale
  // `config set env staging` silently routes this prod-minted session's
  // follow-up calls to staging-api with a production token → 401 (WorkOS envs
  // are separate). Persist the resolved env so the whole session is coherent.
  const bootstrapEnv = getBootstrapEnv();
  if (bootstrapEnv) setPersistedEnv(bootstrapEnv);
  writeWorkspaceConfig({
    activeWorkspaceId: data.workspace.id,
    activeWorkspaceSlug: data.workspace.name,
  });
  // Agent setup happens in runWizard at the end of this function, once the
  // workspace is settled — same single point the device flow uses.

  // alias machineId → workosSub once per (machine, user) and
  // emit cli_logged_in. workspace publicId is already on disk above so
  // baseline workspace_id resolves. Fail-open: posthog hiccup ≠ blocked login.
  // Pass email so the PostHog Person profile shows the human identity for CLI
  // events without requiring a frontend visit. The bootstrap-code response
  // shape only carries email, not first/last name.
  await posthogAliasAndIdentify({
    jwt: data.accessToken,
    loginMethod: 'code',
    email: data.user.email,
  });

  // NOTE: prior.workspaceSlug is the stored activeWorkspaceSlug (set on line 438
  // to data.workspace.name); today slug === name for all existing sessions. If a
  // future rename sanitizes slug to a lowercase form, update this comparison to
  // compare against workspace.id (publicId) or keep a stored workspace.name field.
  if (
    prior &&
    (prior.email !== data.user.email || prior.workspaceSlug !== data.workspace.name)
  ) {
    console.log(
      `${c.success(icon.success)} Replaced previous session (was: ${displayEmail(prior.email)}, workspace "${prior.workspaceSlug}")`,
    );
  }
  console.log(
    `${c.success(icon.success)} Logged in as ${displayEmail(data.user.email)}, workspace "${data.workspace.name}" (${data.workspace.id})`,
  );

  await runWizard({ phone: opts.phone, next: opts.next, json: opts.json });
}

/**
 * Browser-free login over the auth.md user-claimed email-OTP flow.
 *
 * TTY: claim -> prompt the 6-digit code -> complete, all in one call.
 * Non-interactive / --json: the OTP arrives out-of-band, so this splits into
 * two invocations keyed by registrationId:
 *   1. `login --email <e> --json`        -> prints { registrationId, expiresAt }
 *   2. `login --email <e> --registration-id <id> --otp <code> --json` -> completes
 * Persists an org-scoped agent credential — an opaque hmok_ token (no refresh token).
 */
export async function runAgentClaimLogin(opts: {
  email: string;
  otp?: string;
  registrationId?: string;
  scopes?: string[];
  /**
   * AIT-525: the org CLI commands act in, by org_ id or name. Without it the
   * server picks the account's oldest org, which for a multi-org user is rarely
   * the one they came to work in — and it can never be changed afterwards.
   */
  organization?: string;
  json?: boolean;
}): Promise<void> {
  const { fetchSupportedScopes, initiateClaim, completeClaim } = await import(
    '../api/agent-auth.js'
  );

  if (opts.otp && !opts.registrationId) {
    throw new ValidationError(
      '--otp requires --registration-id (from the first `login --email` call).',
    );
  }

  // Prompting is only possible on an interactive terminal and not in --json.
  const interactive = Boolean(process.stdin.isTTY) && !opts.json;

  // Split step 2 (or interactive completion): registrationId already known.
  if (opts.registrationId) {
    if (!opts.otp && !interactive) {
      throw new ValidationError(
        '--otp is required with --registration-id in non-interactive or --json mode.',
      );
    }
    const otp = opts.otp ?? (await promptOtp());
    await persistAgentCredential(
      await completeClaim({
        registrationId: opts.registrationId,
        otp,
        organization:
          opts.organization ??
          pendingLogins().find((p) => p.registrationId === opts.registrationId)?.organization,
      }),
      opts.email,
      opts.json,
    );
    return;
  }

  // Step 1: request scopes (full vocabulary unless narrowed) and initiate.
  const scopes =
    opts.scopes && opts.scopes.length > 0
      ? opts.scopes
      : await fetchSupportedScopes();
  if (scopes.length === 0) {
    // AIT-652: an empty scope discovery response is a backend contract
    // break, not user input; sev2 so it reaches Sentry. Exit code stays 2.
    const err = new UnexpectedError(
      'Could not resolve any scopes to request. Pass --scope <name> explicitly.',
      'SCOPES_UNRESOLVED',
    );
    err.exitCode = 2;
    throw err;
  }
  const claim = await initiateClaim({ email: opts.email, scopes });

  // Non-interactive: cannot prompt. Emit the handle and stop; caller completes
  // with --registration-id + --otp.
  if (!interactive) {
    // AIT-831: step 2 often comes back without --org, and used to land in the
    // account's oldest org. Say it in `next` and remember it here as well.
    // Written without one too: the server hands a restarted login the same id
    // while its code is live, and the last step 1 is the one that counts.
    const { organization } = opts;
    safeWriteFileSync(
      getPendingLoginFile(),
      // The newest few are plenty: a code lives 10 minutes.
      JSON.stringify([
        { registrationId: claim.registrationId, organization },
        ...pendingLogins().filter((p) => p.registrationId !== claim.registrationId),
      ].slice(0, 20)),
    );
    process.stdout.write(
      JSON.stringify({
        ok: true,
        registrationId: claim.registrationId,
        expiresAt: claim.expiresAt,
        next: `login --email <e> --registration-id <id> --otp <code>${organization ? ` --org '${organization.replaceAll("'", `'\\''`)}'` : ''}`,
      }) + '\n',
    );
    return;
  }

  console.log(
    `\n${c.success(icon.success)} We emailed a 6-digit code to ${opts.email}\n`,
  );
  const otp = await promptOtp();
  await persistAgentCredential(
    await completeClaim({
      registrationId: claim.registrationId,
      otp,
      organization: opts.organization,
    }),
    opts.email,
    opts.json,
  );
}

/**
 * The organization each recent step 1 was asked for, newest first, one entry per
 * registration so logins for two accounts never take each other's.
 */
function pendingLogins(): { registrationId?: string; organization?: string }[] {
  try {
    const pending = JSON.parse(readFileSync(getPendingLoginFile(), 'utf-8'));
    return Array.isArray(pending) ? pending.filter((p) => p && typeof p === 'object') : [];
  } catch {
    // No pending login, or an unreadable file: the server's default applies.
    return [];
  }
}

async function promptOtp(): Promise<string> {
  const { input } = await import('@inquirer/prompts');
  const value = await input({
    message: 'Enter the 6-digit code',
    validate: (v: string) =>
      /^\d{6}$/.test(v.trim()) ? true : 'Enter the 6-digit code from the email.',
  });
  return value.trim();
}

async function persistAgentCredential(
  cred: {
    accessToken: string;
    scopes: string[];
    credentialPublicId: string;
    organizationPublicId?: string;
    organizations?: Array<{ publicId: string; name: string }>;
  },
  email: string,
  json?: boolean,
): Promise<void> {
  // This session IS an org credential, so nothing gets minted — but a key a
  // previous WorkOS session minted must not outlive it.
  await revokeCredentialsForReplacedSession();
  await saveCredentials({
    accessToken: cred.accessToken,
    refreshToken: '',
    expiresAt: 0,
    kind: 'agent',
    credentialPublicId: cred.credentialPublicId,
    scopes: cred.scopes,
    email,
    orgPublicId: cred.organizationPublicId,
  });
  await revalidateActiveWorkspace(json);
  await maybeSetupAgents();
  if (json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        credentialPublicId: cred.credentialPublicId,
        scopes: cred.scopes,
        organizationPublicId: cred.organizationPublicId,
        organizations: cred.organizations,
      }) + '\n',
    );
    return;
  }
  const n = cred.scopes.length;
  const bound = cred.organizations?.find(
    (o) => o.publicId === cred.organizationPublicId,
  );
  // AIT-525: name the org. CLI commands stay in it for good, and a multi-org
  // user who isn't told which one they got only finds out through a permission
  // error three commands later.
  const orgLabel = bound
    ? `, organization "${bound.name}"`
    : cred.organizationPublicId
      ? `, organization ${cred.organizationPublicId}`
      : '';
  console.log(
    `${c.success(icon.success)} Logged in as ${displayEmail(email)}${orgLabel} (${n} scope${n === 1 ? '' : 's'})`,
  );
  const others = (cred.organizations ?? []).filter(
    (o) => o.publicId !== cred.organizationPublicId,
  );
  if (others.length > 0) {
    console.log(
      `\n${c.dim('Commands work in that organization. Your agents reach all of yours through MCP. Others on your account:')}`,
    );
    for (const o of others) console.log(`  ${o.name} ${c.dim(o.publicId)}`);
    console.log(
      c.dim(
        `\nTo run commands in one of them: ${cliCommandPrefix()} login --email ${email} --org <org_id>`,
      ),
    );
  }
}

/**
 * AIT-131: scripted email logins (`--registration-id --otp`) never run the
 * wizard, so a stale activeWorkspaceId in config.json survives a backend
 * reset and the first post-login command 404s. After the new credential is
 * saved, check the stored selection against the live workspace list: keep a
 * valid one, adopt the only workspace when there is exactly one, otherwise
 * clear it so the next command falls back to the picker/hint path.
 * Non-fatal by design — a scope-limited credential must never fail login.
 */
async function revalidateActiveWorkspace(json?: boolean): Promise<void> {
  const { readWorkspaceConfig, writeWorkspaceConfig } = await import(
    '../commands/workspace.js'
  );
  const existing = readWorkspaceConfig();
  if (!existing.activeWorkspaceId) return;
  let workspaces: unknown;
  try {
    const { apiClient } = await import('../api/client.js');
    workspaces = await apiClient('/workspaces');
  } catch {
    // Workspace listing can fail for scope-limited credentials; the login
    // itself succeeded, so let the next command surface any real error.
    return;
  }
  // Bad 2xx shape → keep the config untouched rather than clearing on junk.
  if (!Array.isArray(workspaces)) return;
  const list = workspaces as Workspace[];
  if (list.some((w) => w.id === existing.activeWorkspaceId)) return;
  const only = list.length === 1 ? list[0] : undefined;
  writeWorkspaceConfig({
    activeWorkspaceId: only?.id,
    activeWorkspaceSlug: only?.name,
  });
  if (!json) {
    const hint =
      list.length === 0
        ? `Run: ${c.dim(`${cliCommandPrefix()} workspace new <name>`)}`
        : `Run: ${c.dim(`${cliCommandPrefix()} workspace use <name>`)}`;
    console.log(
      only
        ? `${c.warn('!')} Previous workspace no longer exists; switched to ${c.dim(only.name)}`
        : `${c.warn('!')} Previous workspace no longer exists. ${hint}`,
    );
  }
}

export function loginCommand(program: Command): void {
  const login = program
    .command('login')
    .description('Authenticate with HookMyApp via browser')
    .option('--phone <phone>', 'Skip sandbox session picker; use this phone')
    .option(
      '--wizard',
      'Run the post-login wizard (default after browser sign-in)',
      false,
    )
    .option(
      '--next <action>',
      'Non-interactive next-action for scripts/CI (sandbox|channels|exit)',
    )
    .option(
      '--code <code>',
      'Exchange a dashboard-minted bootstrap code (zero browser interaction)',
    )
    .option('--email <email>', 'Browser-free sign-in via auth.md email code')
    .option(
      '--otp <code>',
      'The 6-digit code (with --registration-id, for non-interactive login)',
    )
    .option(
      '--registration-id <id>',
      'Registration id from the first `login --email` call',
    )
    .option(
      '--scope <scope...>',
      'Request specific scopes instead of the full set (repeatable)',
    )
    .option(
      '--org <organization>',
      'The organization commands run in (name, or org_ id from `workspace list`)',
    )
    .action(
      async (opts: {
        phone?: string;
        wizard?: boolean;
        next?: string;
        code?: string;
        email?: string;
        otp?: string;
        registrationId?: string;
        scope?: string[];
        org?: string;
      }) => {
        // AIT-438: HOOKMYAPP_API_KEY outranks the stored credential, so a
        // login completed now would be authenticated over and have no effect.
        // Refuse with the fix rather than let the user sign in for nothing
        // (same contract as `gh auth login` under GH_TOKEN).
        if (envApiKey()) {
          throw new ValidationError(
            `${API_KEY_ENV_VAR} is set, and it takes precedence over a stored login — signing in now would have no effect. ` +
              `Unset ${API_KEY_ENV_VAR} first, then run: ${cliCommandPrefix()} login`,
          );
        }
        // Reject an invalid --next locally (exit 2) instead of silently
        // coercing it to undefined — `login --next bogus` previously ran the
        // default flow and exited 0, hiding the typo.
        if (
          opts.next !== undefined &&
          opts.next !== 'sandbox' &&
          opts.next !== 'channels' &&
          opts.next !== 'exit'
        ) {
          throw new ValidationError(
            `--next must be one of: sandbox, channels, exit (got "${opts.next}").`,
          );
        }
        const nextAction = opts.next as
          | 'sandbox'
          | 'channels'
          | 'exit'
          | undefined;
        const json = program.opts().json === true;

        // auth.md completion flags are meaningless without --email; reject them
        // up front instead of silently falling through to the browser flow.
        if (
          !opts.email &&
          (opts.otp || opts.registrationId || (opts.scope?.length ?? 0) > 0)
        ) {
          throw new ValidationError(
            '--otp, --registration-id, and --scope require --email.',
          );
        }
        if (opts.org && opts.code) {
          throw new ValidationError(
            '--org cannot be combined with --code: the code already belongs to a workspace.',
          );
        }
        // Shape-check locally: a typo'd org id should not cost an OTP round-trip.
        // Anything without the org_ prefix is a name, which only the server can check.
        if (opts.org?.startsWith('org_') && !isValidPublicId(opts.org, 'org')) {
          throw new ValidationError(
            `--org "${opts.org}" is not an org publicId (org_ followed by 8 characters). Run: ${cliCommandPrefix()} workspace list --json`,
          );
        }

        // auth.md browser-free branch. Mutually exclusive with --code/--wizard;
        // runs before them so a bad combination is rejected up front.
        if (opts.email) {
          if (opts.wizard || opts.code) {
            throw new ValidationError(
              '--email cannot be combined with --code or --wizard.',
            );
          }
          await runAgentClaimLogin({
            email: opts.email,
            otp: opts.otp,
            registrationId: opts.registrationId,
            scopes: opts.scope,
            organization: opts.org,
            json,
          });
          return;
        }

        // bootstrap-code branch. MUST run BEFORE the wizard
        // fast-path and BEFORE device-flow initiation so --code --wizard is
        // flagged as a programming error (mutually exclusive).
        if (opts.code) {
          if (opts.wizard) {
            throw new ValidationError(
              '--code and --wizard are mutually exclusive.',
            );
          }
          await runBootstrapCodeExchange(opts.code, {
            phone: opts.phone,
            next: nextAction,
            json,
          });
          return;
        }

        // --wizard is the integration-test fast path: skip browser auth and
        // run the wizard directly against whatever credentials the seed
        // helper stashed in $HOME/.hookmyapp/credentials.json.
        if (opts.wizard) {
          await runWizard({ phone: opts.phone, organization: opts.org, next: nextAction, json });
          return;
        }

        let res: Response;
        try {
          res = await timedFetch('https://api.workos.com/user_management/authorize/device', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: getEffectiveWorkosClientId() }),
          });
        } catch (err) {
          // Name the host that actually failed + keep the cause — the default
          // copy blamed "HookMyApp API" and hid the underlying error, which
          // made the nightly failures undiagnosable (AIT-88).
          const { describeFetchError } = await import('../api/client.js');
          throw new NetworkError(
            `Could not connect to the sign-in service (api.workos.com): ${describeFetchError(err)}. Check your internet connection or try again later.`,
          );
        }

        if (!res.ok) {
          // AIT-652: a non-2xx from the sign-in service is a dependency
          // failure, not an expired session; sev2 so it reaches Sentry.
          const err = new UnexpectedError('Failed to initiate login. Try again later.', 'WORKOS_DEVICE_AUTH_FAILED');
          err.exitCode = 4;
          throw err;
        }

        const {
          device_code,
          user_code,
          verification_uri,
          verification_uri_complete,
          interval,
          expires_in,
        } = await readBody(res.json(), 'Lost the connection to the sign-in service (api.workos.com). Try again.');
        // AIT-652: a 2xx missing the fields the poll needs is a sign-in
        // service contract break, not a user state; sev2 so it reaches Sentry.
        const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
        if (!nonEmpty(device_code) || !nonEmpty(user_code) ||
            typeof expires_in !== 'number' || !(expires_in > 0) ||
            (!nonEmpty(verification_uri) && !nonEmpty(verification_uri_complete))) {
          const err = new UnexpectedError('Failed to initiate login. Try again later.', 'WORKOS_DEVICE_AUTH_MALFORMED');
          err.exitCode = 4;
          throw err;
        }

        console.log(`\nOpening browser to authenticate...\nCode: ${user_code}\n`);

        // Print the verification URL as text so a headless/browserless host
        // (CI, SSH, agent) can relay it instead of being stuck waiting on a
        // browser that never opened (D5).
        const verifyUrl = nonEmpty(verification_uri_complete) ? verification_uri_complete : verification_uri;
        process.stdout.write(`To finish signing in, open:\n${verifyUrl}\n`);

        // Integration-test hook: when set, write the verification URI to a file
        // so the integration suite can drive a headless browser through it.
        if (process.env.HOOKMYAPP_LOGIN_URL_FILE) {
          const fs = await import('node:fs/promises');
          await fs.writeFile(process.env.HOOKMYAPP_LOGIN_URL_FILE, verifyUrl);
        }

        // Open browser — wrapped so a browserless/headless host degrades to the
        // URL printed above instead of throwing (review finding 8).
        const open = (await import('open')).default;
        try {
          await open(verifyUrl);
        } catch {
          /* no browser — verification URL already printed above */
        }

        await pollForTokens({
          clientId: getEffectiveWorkosClientId(),
          deviceCode: device_code,
          expiresIn: expires_in,
          // WorkOS sends the poll interval; 5s is the RFC 8628 default if absent.
          interval: typeof interval === 'number' && Number.isFinite(interval) && interval >= 0 ? interval : 5,
        });

        // Auto-chain into the wizard.
        await runWizard({ phone: opts.phone, organization: opts.org, next: nextAction, json });
      },
    );

  addExamples(
    login,
    `
EXAMPLES:
  $ hookmyapp login
  $ hookmyapp login --email you@example.com                # browser-free (prompts for a code)
  $ hookmyapp login --email you@example.com --json         # step 1: prints registrationId
  $ hookmyapp login --email you@example.com --registration-id <id> --otp 123456 --json  # step 2
  $ hookmyapp login --email you@example.com --org "Acme Corp"     # pick the organization
  $ hookmyapp login --code hma_boot_xxx                    # zero-browser AI paste
  $ hookmyapp login --org "Acme Corp"                      # browser, in this organization
  $ hookmyapp login --workspace acme-corp                  # preselect workspace
  $ hookmyapp login --next sandbox --phone +15551234567    # scripts / CI

After an --email login, commands run in one organization for the life of the
login (workspace use cannot move it). Pass --org to pick, by name or org_ id.
The browser login below can switch freely. Either way, agents connected through
MCP reach every organization you belong to.

This runs the post-login wizard:
  1. Browser sign-in (or --code <bootstrap-code> to skip the browser)
  2. Workspace picker (if you belong to more than one)
  3. Prints a "Next steps" guide (or runs --next / --phone non-interactively)
`,
  );
}
