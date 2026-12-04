import { useEffect, useRef, useState } from "react";
import { apiFetch, apiUrl, proposeBrowserTitle } from "@/lib/repositories/rest-repositories";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { ConnectIntegrationButton } from "@/components/integrations/ConnectIntegrationButton";
import { useIntegrationStatus } from "@/hooks/use-integration-status";
import {
  useConnections,
  useDisconnect,
  useOperatorLogin,
  useOperatorLogout,
  useOperatorSession,
} from "@/hooks/use-one-connections";
import { type IngestSummaryResponse, usePipelineStatus } from "@/hooks/use-pipeline-status";

const sourceAccounts = ["airbnb-main", "airbnb-ruby", "airbnb-manuka22"];
const pipelineModes = ["folder-watch", "email", "built-in", "google-sheets"];

function StatusBadge({ state }: { state: string }) {
  const variant =
    state === "ready"
      ? "default"
      : state === "planned"
        ? "secondary"
        : state === "missing_path"
          ? "destructive"
          : "outline";
  return <Badge variant={variant}>{state}</Badge>;
}

export function SummaryPanel({ summary }: { summary: IngestSummaryResponse | null }) {
  if (!summary) return null;
  const errors = Array.isArray(summary.errors) ? summary.errors : [];
  return (
    <div className="rounded-xl border border-border bg-muted/30 p-4 text-sm">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <div><span className="text-muted-foreground">Processed</span><div className="font-semibold">{summary.processed}</div></div>
        <div><span className="text-muted-foreground">Created</span><div className="font-semibold">{summary.created}</div></div>
        <div><span className="text-muted-foreground">Updated</span><div className="font-semibold">{summary.updated}</div></div>
        <div><span className="text-muted-foreground">Skipped</span><div className="font-semibold">{summary.skipped}</div></div>
        <div><span className="text-muted-foreground">Dead letters</span><div className="font-semibold">{summary.deadLetters}</div></div>
        <div><span className="text-muted-foreground">Dry run</span><div className="font-semibold">{String(summary.dryRun)}</div></div>
      </div>
      {errors.length > 0 && (
        <ul role="alert" aria-live="polite" className="mt-3 space-y-1 text-red-700 dark:text-red-400">
          {errors.map((error, index) => (
            <li key={`${error?.code ?? "ERR"}-${error?.field ?? ""}-${index}`}>
              {error?.code ?? "ERROR"}: {error?.message ?? "Request failed"}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function isIngestErrorItem(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === "string" && typeof candidate.message === "string";
}

export function isIngestSummaryResponse(body: unknown): body is IngestSummaryResponse {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const candidate = body as Record<string, unknown>;
  return (
    typeof candidate.syncRunId === "string" &&
    typeof candidate.dryRun === "boolean" &&
    Array.isArray(candidate.errors) &&
    candidate.errors.every(isIngestErrorItem) &&
    typeof candidate.processed === "number" && Number.isFinite(candidate.processed) &&
    typeof candidate.created === "number" && Number.isFinite(candidate.created) &&
    typeof candidate.updated === "number" && Number.isFinite(candidate.updated) &&
    typeof candidate.skipped === "number" && Number.isFinite(candidate.skipped) &&
    typeof candidate.deadLetters === "number" && Number.isFinite(candidate.deadLetters)
  );
}

function createNormalizedErrorSummary(code: string, message: string, dryRun: boolean): IngestSummaryResponse {
  return {
    syncRunId: "",
    dryRun,
    processed: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    deadLetters: 0,
    errors: [{ code, message }],
  };
}

export async function parseIngestSummaryResponse(
  response: Response,
  fallbackDryRun = false,
): Promise<IngestSummaryResponse> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (isIngestSummaryResponse(body)) {
    if (response.ok || body.errors.length > 0) {
      return body;
    }
    return {
      ...body,
      errors: [
        {
          code: `HTTP_${response.status}`,
          message: response.statusText || `Request failed with status ${response.status}`,
        },
      ],
    };
  }

  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const rawMessage =
    typeof record?.error === "string" && record.error.trim().length > 0
      ? record.error.trim()
      : typeof record?.message === "string" && record.message.trim().length > 0
        ? record.message.trim()
        : response.statusText;
  const errorMessage = rawMessage || `Request failed with status ${response.status}`;

  return createNormalizedErrorSummary(`HTTP_${response.status}`, errorMessage, fallbackDryRun);
}

export async function submitForm(url: string, formData: FormData): Promise<IngestSummaryResponse> {
  const dryRun = formData.get("dryRun") === "true";
  try {
    const response = await apiFetch(apiUrl(url), {
      method: "POST",
      body: formData,
      credentials: "include",
    });
    return parseIngestSummaryResponse(response, dryRun);
  } catch (error) {
    const message = error instanceof Error && error.message.trim() ? error.message.trim() : "Network request failed";
    return createNormalizedErrorSummary("NETWORK_ERROR", message, dryRun);
  }
}

export async function runPipeline(payload: Record<string, unknown>): Promise<IngestSummaryResponse> {
  const dryRun = payload.dryRun === true || payload.dryRun === "true";
  try {
    const response = await apiFetch(apiUrl("/api/ingest/pipeline/run"), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return parseIngestSummaryResponse(response, dryRun);
  } catch (error) {
    const message = error instanceof Error && error.message.trim() ? error.message.trim() : "Network request failed";
    return createNormalizedErrorSummary("NETWORK_ERROR", message, dryRun);
  }
}

function getDisconnectErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Disconnect failed. Try again.";
}

type ConnectorKey = "google-sheets" | "google-drive" | "gmail";
const CONNECTORS: Array<{ key: ConnectorKey; label: string }> = [
  { key: "google-sheets", label: "Google Sheets" },
  { key: "google-drive", label: "Google Drive" },
  { key: "gmail", label: "Gmail" },
];
function ConnectorAvailabilityList({ authenticated, savedRows }: { authenticated: boolean; savedRows: Array<{ platform: string; connection_key: string; status: string }> }) {
  return (
    <div className="rounded-lg border p-3 text-sm">
      <div className="mb-2 text-xs uppercase tracking-wide text-muted-foreground">Available connectors</div>
      <ul className="divide-y">
        {CONNECTORS.map(({ key, label }) => {
          const matches = savedRows.filter((row) => row.platform === key);
          const validated = matches.length > 0 && matches.every((row) => row.status === "active");
          return (
            <li key={key} className="flex items-center justify-between gap-3 py-2">
              <div>
                <div className="font-medium">{label}</div>
                <div className="text-xs text-muted-foreground">{matches.length === 0 ? "No saved connection" : `${matches.length} saved`}</div>
              </div>
              {authenticated && validated ? <Badge>Validated</Badge> : <Badge variant="outline">{authenticated ? "Not validated" : "Locked"}</Badge>}
            </li>
          );
        })}
      </ul>
      {!authenticated ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Authenticate via the Operator Access card above to unlock connect actions for these providers.
        </p>
      ) : null}
    </div>
  );
}
export function IntegrationsPage() {
  const operatorSession = useOperatorSession();
  const operatorLogin = useOperatorLogin();
  const operatorLogout = useOperatorLogout();
  const authenticated = operatorSession.data?.authenticated === true;
  const integrationStatus = useIntegrationStatus();
  const status = usePipelineStatus();
  const connections = useConnections(authenticated);
  const disconnect = useDisconnect();
  const [uploadSummary, setUploadSummary] = useState<IngestSummaryResponse | null>(null);
  const [runSummary, setRunSummary] = useState<IngestSummaryResponse | null>(null);
  const [uploadKind, setUploadKind] = useState("listings");
  const [uploadSourceAccount, setUploadSourceAccount] = useState("airbnb-main");
  const [uploadDryRun, setUploadDryRun] = useState(true);
  const [runMode, setRunMode] = useState("built-in");
  const [runTargetKind, setRunTargetKind] = useState("listings");
  const [runSourceAccount, setRunSourceAccount] = useState("airbnb-main");
  const [runDryRun, setRunDryRun] = useState(true);
  const [connectionKey, setConnectionKey] = useState("");
  const [operatorPassword, setOperatorPassword] = useState("");
  const [approvalAccount, setApprovalAccount] = useState("");
  const [approvalListing, setApprovalListing] = useState("");
  const [approvalTitle, setApprovalTitle] = useState("");
  const [approvalStatus, setApprovalStatus] = useState("");
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const onOperatorLogin = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    operatorLogin.mutate(operatorPassword.trim(), { onSuccess: () => setOperatorPassword("") });
  };

  const providerState = integrationStatus.isLoading
    ? "checking"
    : integrationStatus.error
      ? "unavailable"
      : (integrationStatus.data?.status ?? "unavailable");
  const providerBadgeVariant =
    providerState === "connected"
      ? "default"
      : providerState === "checking"
        ? "outline"
        : "destructive";
  const providerGuidance =
    providerState === "connected"
      ? "withone is ready. Use connect actions to add or refresh Google services, then use saved connection keys below for operator-run flows."
      : providerState === "disconnected"
        ? "No active withone session detected. Use one of the connect actions below, complete OAuth in withone, then confirm the saved connection appears before running email or Google Sheets ingestion."
        : providerState === "checking"
          ? "Checking provider health now. Saved connections remain listed below while status refresh completes."
          : "Provider health is unavailable. Check API reachability for /api/integrations/status, then refresh this page before troubleshooting saved connections.";
  const modeNeedsConnectionKey = runMode === "email" || runMode === "google-sheets";
  const disconnectingKey = disconnect.isPending ? disconnect.variables : null;

  const onUpload = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (uploadBusy) return;
    const form = event.currentTarget;
    const formData = new FormData(form);
    formData.set("dryRun", String(uploadDryRun));
    formData.set("sourceAccount", uploadSourceAccount);
    setUploadBusy(true);
    try {
      const summary = await submitForm(`/api/ingest/${uploadKind}`, formData);
      if (mountedRef.current) setUploadSummary(summary);
    } finally {
      if (mountedRef.current) setUploadBusy(false);
    }
  };

  const onRun = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (runBusy) return;
    setRunBusy(true);
    try {
      const summary = await runPipeline({
        mode: runMode,
        targetKind: runTargetKind,
        sourceAccount: runSourceAccount,
        dryRun: runDryRun,
        connectionKey: connectionKey || undefined,
      });
      if (mountedRef.current) setRunSummary(summary);
    } finally {
      if (mountedRef.current) setRunBusy(false);
    }
  };

  return (
    <main className="min-h-screen bg-gradient-to-br from-background via-background to-brass/10 px-6 py-8">
      <div className="mx-auto flex max-w-7xl flex-col gap-6">
        <div>
          <p className="text-sm font-medium uppercase tracking-[0.25em] text-brass">Administration</p>
          <h1 className="font-serif text-4xl font-semibold text-foreground">Integrations & Ingestion</h1>
          <p className="mt-2 max-w-3xl text-muted-foreground">
            Connect Google services through withone, inspect pipeline readiness, upload CSV files, and run ingestion sources from one operator surface.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Propose Airbnb title change</CardTitle>
            <CardDescription>Creates a pending request for Just Automate. An operator must fetch, review, and approve it in an authenticated Airbnb host tab. Use public listing text only.</CardDescription>
          </CardHeader>
          <CardContent>
            <form className="grid gap-3" onSubmit={async event => {
              event.preventDefault();
              if (!authenticated || approvalBusy) return;
              setApprovalBusy(true);
              try {
                const result = await proposeBrowserTitle({ sourceAccount: approvalAccount.trim(), listingId: approvalListing.trim(), title: approvalTitle.trim() });
                setApprovalStatus(`Request ${result.request.id} is pending in Just Automate. Airbnb has not been changed.`);
              } catch { setApprovalStatus("Could not create request. Check the operator session, account, listing ID, and public title."); }
              finally { setApprovalBusy(false); }
            }}>
              <Label>Source account<Input required value={approvalAccount} onChange={event => setApprovalAccount(event.target.value)} disabled={!authenticated || approvalBusy} /></Label>
              <Label>Airbnb listing ID<Input required pattern="[0-9]{5,}" value={approvalListing} onChange={event => setApprovalListing(event.target.value)} disabled={!authenticated || approvalBusy} /></Label>
              <Label>Proposed public title<Input required maxLength={50} value={approvalTitle} onChange={event => setApprovalTitle(event.target.value)} disabled={!authenticated || approvalBusy} /></Label>
              <Button type="submit" disabled={!authenticated || approvalBusy}>{approvalBusy ? "Creating request..." : "Create pending approval"}</Button>
              <p role="status">{approvalStatus || (authenticated ? "No request created yet." : "Sign in with Operator Access to create proposals.")}</p>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Operator Access</CardTitle>
            <CardDescription>Authenticate before managing provider connections.</CardDescription>
          </CardHeader>
          <CardContent>
            {operatorSession.isLoading ? (
              <p className="text-sm text-muted-foreground">Checking operator session...</p>
            ) : authenticated ? (
              <div className="flex items-center justify-between gap-4">
                <div>
                  <Badge>Authenticated</Badge>
                  <p className="mt-2 text-sm text-muted-foreground">Connection controls are unlocked for this browser session.</p>
                </div>
                <Button variant="outline" disabled={operatorLogout.isPending} onClick={() => operatorLogout.mutate()}>
                  {operatorLogout.isPending ? "Signing out..." : "Sign out"}
                </Button>
              </div>
            ) : (
              <form className="max-w-md space-y-3" onSubmit={onOperatorLogin}>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <Label className="flex-1">
                    Operator password
                    <Input
                      type="password"
                      autoComplete="current-password"
                      value={operatorPassword}
                      aria-invalid={operatorLogin.isError}
                      aria-describedby={operatorLogin.isError ? "operator-login-error" : undefined}
                      onChange={(event) => {
                        if (operatorLogin.isError) {
                          operatorLogin.reset();
                        }
                        setOperatorPassword(event.target.value);
                      }}
                      required
                    />
                  </Label>
                  <Button type="submit" disabled={operatorLogin.isPending}>
                    {operatorLogin.isPending ? "Signing in..." : "Sign in"}
                  </Button>
                </div>
                {operatorLogin.isError ? (
                  <p
                    id="operator-login-error"
                    role="alert"
                    aria-live="polite"
                    className="text-sm text-destructive"
                  >
                    {operatorLogin.error?.message || "Invalid operator password."}
                  </p>
                ) : null}
              </form>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Pipeline Status</CardTitle>
            <CardDescription>Safe connector readiness view. Secrets, private keys, and tokens are never exposed.</CardDescription>
          </CardHeader>
          <CardContent>
            {status.isLoading ? <p>Loading...</p> : status.error ? <p className="text-destructive">Failed to load pipeline status.</p> : (
              <div className="overflow-hidden rounded-xl border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/60 text-left">
                    <tr><th className="p-3">Connector</th><th className="p-3">State</th><th className="p-3">Enabled</th><th className="p-3">Detail</th></tr>
                  </thead>
                  <tbody>
                    {status.data?.connectors.map((connector) => (
                      <tr key={connector.mode} className="border-t">
                        <td className="p-3 font-medium">{connector.mode}</td>
                        <td className="p-3"><StatusBadge state={connector.state} /></td>
                        <td className="p-3">{connector.enabled ? "yes" : "no"}</td>
                        <td className="p-3 text-muted-foreground">{connector.detail}{connector.path ? ` (${connector.path})` : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>withone Connections</CardTitle>
              <CardDescription>Connection references saved by this app after WithOne OAuth completes.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="rounded-lg border bg-muted/30 p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium">Provider Health</div>
                    <div className="text-muted-foreground">withone</div>
                  </div>
                  <Badge variant={providerBadgeVariant}>{providerState}</Badge>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">{providerGuidance}</p>
                {integrationStatus.data?.error ? (
                  <p className="mt-2 text-xs text-destructive">{integrationStatus.data.error}</p>
                ) : null}
              </div>
<ConnectorAvailabilityList authenticated={authenticated} savedRows={connections.data ?? []} />
              {authenticated ? (
                <div className="flex flex-wrap gap-3">
                  <ConnectIntegrationButton platform="google-sheets" authenticated={authenticated} />
                  <ConnectIntegrationButton platform="google-drive" authenticated={authenticated} />
                  <ConnectIntegrationButton platform="gmail" authenticated={authenticated} />
                </div>
              ) : (
                <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
                  Sign in above to connect or disconnect provider accounts.
                </p>
              )}
              <div className="space-y-2">
                {disconnect.isError ? (
                  <div role="alert" aria-live="polite" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-red-700 dark:text-red-400">
                    {getDisconnectErrorMessage(disconnect.error)}
                  </div>
                ) : null}
                {(connections.data ?? []).map((connection) => (
                  <div key={connection.id} className="flex items-center justify-between rounded-lg border p-3 text-sm">
                    <div>
                      <div className="font-medium">{connection.display_name ?? connection.platform}</div>
                      <div className="text-muted-foreground">{connection.platform} / {connection.status}</div>
                      {connection.last_error ? <div className="mt-1 text-xs text-destructive">{connection.last_error}</div> : null}
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={disconnect.isPending}
                      onClick={() => {
                        disconnect.reset();
                        disconnect.mutate(connection.connection_key);
                      }}
                    >
                      {disconnectingKey === connection.connection_key ? "Disconnecting..." : "Disconnect"}
                    </Button>
                  </div>
                ))}
                {connections.data?.length === 0 ? (
                  <div className="rounded-lg border border-dashed bg-muted/20 p-4 text-sm">
                    <div className="font-medium">No saved connections yet</div>
                    <p className="mt-1 text-muted-foreground">
                      Start with one of the connect actions above. After withone approval completes, return here and verify the saved connection key before running email or Google Sheets ingestion.
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    App-saved connection keys support operator-run email and Google Sheets ingestion without exposing provider secrets in this dashboard.
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Manual CSV Upload</CardTitle>
              <CardDescription>Upload listings or reservations CSV files. Dry run is enabled by default.</CardDescription>
            </CardHeader>
            <CardContent>
              <form className="space-y-4" onSubmit={onUpload}>
                <div className="grid gap-3 md:grid-cols-2">
                  <Label>Kind<NativeSelect value={uploadKind} onChange={(e) => setUploadKind(e.target.value)}><option value="listings">listings</option><option value="reservations">reservations</option></NativeSelect></Label>
                  <Label>Source account<NativeSelect value={uploadSourceAccount} onChange={(e) => setUploadSourceAccount(e.target.value)}>{sourceAccounts.map((a) => <option key={a} value={a}>{a}</option>)}</NativeSelect></Label>
                </div>
                <Label>CSV/XLSX file<Input name="file" type="file" accept=".csv,.xlsx,.xls" required /></Label>
                <div className="flex items-center gap-3">
                  <Switch id="upload-dry-run" checked={uploadDryRun} onCheckedChange={setUploadDryRun} />
                  <Label htmlFor="upload-dry-run" className="text-sm font-normal">Dry run</Label>
                </div>
                <Button type="submit" disabled={uploadBusy}>{uploadBusy ? "Uploading..." : "Upload"}</Button>
              </form>
              <div className="mt-4"><SummaryPanel summary={uploadSummary} /></div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Manual Pipeline Run</CardTitle>
            <CardDescription>Trigger folder, email, built-in, or Google Sheets ingestion with the same dry-run summary contract.</CardDescription>
          </CardHeader>
          <CardContent>
            <form className="grid gap-4 md:grid-cols-5" onSubmit={onRun}>
              <Label>Mode<NativeSelect value={runMode} onChange={(e) => setRunMode(e.target.value)}>{pipelineModes.map((m) => <option key={m} value={m}>{m}</option>)}</NativeSelect></Label>
              <Label>Target<NativeSelect value={runTargetKind} onChange={(e) => setRunTargetKind(e.target.value)}><option value="listings">listings</option><option value="reservations">reservations</option></NativeSelect></Label>
              <Label>Source account<NativeSelect value={runSourceAccount} onChange={(e) => setRunSourceAccount(e.target.value)}>{sourceAccounts.map((a) => <option key={a} value={a}>{a}</option>)}</NativeSelect></Label>
              <Label>
                Connection key
                <Input value={connectionKey} onChange={(e) => setConnectionKey(e.target.value)} placeholder="required for email/sheets" />
                <span className="mt-1 block text-xs text-muted-foreground">
                  Required for <code>email</code> and <code>google-sheets</code>. Leave blank for <code>folder-watch</code> and <code>built-in</code> runs.
                </span>
              </Label>
              <div className="flex items-end gap-3">
                <Switch id="run-dry-run" checked={runDryRun} onCheckedChange={setRunDryRun} />
                <Label htmlFor="run-dry-run" className="pb-2 text-sm font-normal">Dry run</Label>
              </div>
              <div className="md:col-span-5"><Button type="submit" disabled={runBusy}>{runBusy ? "Running..." : "Run Pipeline"}</Button></div>
            </form>
            <p className="mt-3 text-xs text-muted-foreground">
              {modeNeedsConnectionKey
                ? "Current mode requires saved connection key from withone connections above."
                : "Current mode does not use connection key; pipeline runs with local folder or built-in source configuration."}
            </p>
            <div className="mt-4"><SummaryPanel summary={runSummary} /></div>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
