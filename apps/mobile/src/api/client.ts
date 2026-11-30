import type {
  ChangePasswordRequest,
  ChangePasswordResponse,
  AdminClientResponse,
  AdminClientsResponse,
  AdminGasTypeResponse,
  AdminGasTypesResponse,
  AdminProjectManagerResponse,
  AdminProjectManagersResponse,
  AdminProjectsResponse,
  AdminSupplierResponse,
  AdminSuppliersResponse,
  AdminUserResponse,
  AdminUsersResponse,
  BatchAmendmentsResponse,
  BatchDetailResponse,
  BatchEventDetailResponse,
  BatchHistoryResponse,
  BatchPhotoImageResponse,
  BatchListQuery,
  BatchListResponse,
  CylinderHistoryResponse,
  CreateBatchRequest,
  CreateBatchResponse,
  CreateInitializationRequest,
  CreateInitializationResponse,
  CreateProjectManagerRequest,
  CreateReturnRequest,
  CreateReturnResponse,
  CreateTransferRequest,
  CreateTransferResponse,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateSiteRequest,
  CreateSiteResponse,
  CreateUserRequest,
  GasTypesResponse,
  HistoryFeedQuery,
  HistoryFeedResponse,
  LoginResponse,
  MeResponse,
  ProjectDetailResponse,
  ProjectManagersResponse,
  StoresSummaryResponse,
  ProjectSearchResponse,
  RefreshResponse,
  ResendBatchEmailResponse,
  ClientOptionsResponse,
  SuppliersResponse,
  UpdateBatchRequest,
  UpdateProjectManagerRequest,
  UpdateUserRequest,
  CreateClientRequest,
  CreateGasTypeRequest,
  CreateSupplierRequest,
  DeletionImpactResponse,
  ScanIndexResponse,
  DeletionResponse,
  UpdateClientRequest,
  UpdateGasTypeRequest,
  UpdateSupplierRequest,
  BatchCagesResponse,
  CreateDriverRequest,
  SetBatchCagesRequest,
  DriverImpactResponse,
  DriverResponse,
  DriversResponse,
  UpdateDriverRequest,
} from '@gct/shared';
import { API_URL, configNote } from '../config';
import { loadTokens, saveTokens, clearTokens, type StoredTokens } from '../auth/tokenStore';

// Printed once, at module load. A build carrying an address that cannot work from
// this browser is worth saying plainly — see `resolveApiUrl` in config.ts.
if (configNote) console.info(`[gct] ${configNote}`);

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let tokens: StoredTokens | null = null;
let hydrated = false;
let refreshInFlight: Promise<StoredTokens | null> | null = null;
const authLostListeners = new Set<() => void>();

export function onAuthLost(cb: () => void): () => void {
  authLostListeners.add(cb);
  return () => authLostListeners.delete(cb);
}

async function hydrate(): Promise<void> {
  if (hydrated) return;
  tokens = await loadTokens();
  hydrated = true;
}

/**
 * Adopt a session, and decide whether it outlives the app.
 *
 * `remember` false keeps the tokens in memory ONLY — nothing is written to
 * localStorage or the Keystore, so closing the tab or the app signs you out. That is
 * one rule with one meaning on both targets, which is why it is expressed as "do not
 * persist" rather than as a different storage on each: a web-only sessionStorage
 * branch would have made "remember me" mean something subtly different on the phone
 * than in the browser it is tested in.
 *
 * Anything already on disk is cleared either way. Signing in without ticking the box
 * on a device that remembered you last time has to actually stop remembering you,
 * otherwise the tick does nothing on the machine where it matters most.
 */
export async function setSession(
  next: StoredTokens | null,
  { remember = true }: { remember?: boolean } = {},
): Promise<void> {
  tokens = next;
  hydrated = true;
  if (next && remember) await saveTokens(next);
  else await clearTokens();
}

export async function getSession(): Promise<StoredTokens | null> {
  await hydrate();
  return tokens;
}

async function doRefresh(): Promise<StoredTokens | null> {
  if (!tokens?.refreshToken) return null;
  try {
    const res = await fetch(`${API_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: tokens.refreshToken }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as RefreshResponse;
    const next: StoredTokens = { accessToken: body.accessToken, refreshToken: body.refreshToken };
    await setSession(next);
    return next;
  } catch {
    // Network failure mid-refresh: report "could not refresh" rather than rejecting,
    // so the caller still surfaces a typed ApiError instead of a raw TypeError.
    return null;
  }
}

/** Single-flight refresh — concurrent 401s share one refresh call. */
function refreshOnce(): Promise<StoredTokens | null> {
  refreshInFlight ??= doRefresh().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Skip the Authorization header (login/refresh). */
  anonymous?: boolean;
}

export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  await hydrate();

  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = {};
    // ONLY when there is actually a body. Declaring `application/json` on a request
    // that carries nothing is what Fastify rejects with "Body cannot be empty when
    // content-type is set to 'application/json'" — which is how the Resend email
    // button failed, and how every future body-less POST would have failed too. A
    // request with no body has no content type to declare.
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (!opts.anonymous && tokens?.accessToken) {
      headers.authorization = `Bearer ${tokens.accessToken}`;
    }
    return fetch(`${API_URL}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  };

  let res = await send();

  if (res.status === 401 && !opts.anonymous && tokens?.refreshToken) {
    const refreshed = await refreshOnce();
    if (refreshed) {
      res = await send();
    } else {
      await setSession(null);
      authLostListeners.forEach((cb) => cb());
    }
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  // Never let a non-JSON body (an HTML sign-in page from a forwarded port, a proxy
  // 502) throw a raw SyntaxError past the !res.ok branch below.
  let json: { error?: { code?: string; message?: string; details?: unknown } } | undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }

  if (!res.ok) {
    const err = json?.error ?? {};
    if (res.status === 401) {
      await setSession(null);
      authLostListeners.forEach((cb) => cb());
    }
    throw new ApiError(res.status, err.code ?? 'ERROR', err.message ?? res.statusText, err.details);
  }

  return json as T;
}

// ---- typed endpoints ----

export function apiLogin(email: string, password: string): Promise<LoginResponse> {
  return apiRequest<LoginResponse>('/auth/login', {
    method: 'POST',
    body: { email, password },
    anonymous: true,
  });
}

export function apiMe(): Promise<MeResponse> {
  return apiRequest<MeResponse>('/me');
}

/**
 * Change the signed-in user's own password.
 *
 * The server ends every session the account holds and hands this device a new pair,
 * so the new tokens are installed here — otherwise the very next request would 401 on
 * a revoked refresh token and sign the person out of the phone they just secured.
 *
 * Whether the session is remembered is read from storage rather than assumed: someone
 * who signed in with "Keep me signed in" off must not find themselves persisted on a
 * shared tablet because they changed their password.
 */
export async function apiChangePassword(body: ChangePasswordRequest): Promise<void> {
  const res = await apiRequest<ChangePasswordResponse>('/me/password', { method: 'POST', body });
  const remembered = (await loadTokens()) !== null;
  await setSession(
    { accessToken: res.accessToken, refreshToken: res.refreshToken },
    { remember: remembered },
  );
}

export async function apiLogout(): Promise<void> {
  const session = await getSession();
  if (session?.refreshToken) {
    try {
      await apiRequest<void>('/auth/logout', {
        method: 'POST',
        body: { refreshToken: session.refreshToken },
        anonymous: true,
      });
    } catch {
      // best effort — clear locally regardless
    }
  }
  await setSession(null);
}

// ---- Workflow A (New) ----

export function apiGasTypes(): Promise<GasTypesResponse> {
  return apiRequest<GasTypesResponse>('/gas-types');
}

/** Options for the project-manager dropdown. */
/** The stores console: cylinders in rotation by gas, cage and full/empty. */
export function apiStoresSummary(): Promise<StoresSummaryResponse> {
  return apiRequest<StoresSummaryResponse>('/stores/summary');
}

export function apiProjectManagers(): Promise<ProjectManagersResponse> {
  return apiRequest<ProjectManagersResponse>('/project-managers');
}

/** Suppliers for one gas — the dependent half of the gas/supplier pair. */
export function apiSuppliers(gasTypeId?: string): Promise<SuppliersResponse> {
  const qs = gasTypeId ? `?gasTypeId=${encodeURIComponent(gasTypeId)}` : '';
  return apiRequest<SuppliersResponse>(`/suppliers${qs}`);
}

/** Every distinct site name on record — the combobox's list. */
/**
 * The client directory, for the batch form's Site and Location boxes.
 *
 * One entry per client, carrying the places they take delivery at — so typing narrows
 * the clients and the second box offers only that client's sites.
 */
export function apiClientOptions(): Promise<ClientOptionsResponse> {
  return apiRequest<ClientOptionsResponse>('/clients');
}

export function apiSearchProjects(q: string): Promise<ProjectSearchResponse> {
  return apiRequest<ProjectSearchResponse>(`/projects?q=${encodeURIComponent(q)}`);
}

export function apiGetProject(id: string): Promise<ProjectDetailResponse> {
  return apiRequest<ProjectDetailResponse>(`/projects/${id}`);
}

export function apiCreateProject(body: CreateProjectRequest): Promise<CreateProjectResponse> {
  return apiRequest<CreateProjectResponse>('/projects', { method: 'POST', body });
}

export function apiCreateSite(
  projectId: string,
  body: CreateSiteRequest,
): Promise<CreateSiteResponse> {
  return apiRequest<CreateSiteResponse>(`/projects/${projectId}/sites`, { method: 'POST', body });
}

export function apiCreateBatch(body: CreateBatchRequest): Promise<CreateBatchResponse> {
  return apiRequest<CreateBatchResponse>('/batches', { method: 'POST', body });
}

// ---- Workflow B (Transfer) ----

/**
 * The batch list behind Transfer, Returns and History. One endpoint, one client
 * function: the tabs differ only by the `scope` and toggles they pass in.
 */
export function apiListBatches(query: Partial<BatchListQuery> = {}): Promise<BatchListResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    // An empty filter is an absent filter, not `?supplierId=`, which the server would
    // reject as a zero-length id.
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return apiRequest<BatchListResponse>(`/batches${qs ? `?${qs}` : ''}`);
}

/** Full batch incl. every cylinder — the payload cached for offline scanning. */
/** Every live cylinder and whose it is — the Scan bottles screen's offline lookup. */
export function apiScanIndex(): Promise<ScanIndexResponse> {
  return apiRequest<ScanIndexResponse>('/scan-index');
}

export function apiGetBatch(id: string): Promise<BatchDetailResponse> {
  return apiRequest<BatchDetailResponse>(`/batches/${id}`);
}

/** Each gas of a batch that is in stores, and its cages — the stores manager's screen. */
export function apiBatchCages(id: string): Promise<BatchCagesResponse> {
  return apiRequest<BatchCagesResponse>(`/batches/${enc(id)}/cages`);
}

/** Put a gas into a cage, move it, or take it out of one. Stores manager or PM only. */
export function apiSetBatchCages(
  id: string,
  body: SetBatchCagesRequest,
): Promise<BatchDetailResponse> {
  return apiRequest<BatchDetailResponse>(`/batches/${enc(id)}/cages`, { method: 'PATCH', body });
}

export function apiCreateTransfer(body: CreateTransferRequest): Promise<CreateTransferResponse> {
  return apiRequest<CreateTransferResponse>('/transfers', { method: 'POST', body });
}

/**
 * Re-queue a batch's QR sheet. A 429 carries the server's own remaining lockout in
 * `details.retryAfterSeconds`, which the confirmation screen uses to correct its
 * countdown rather than trusting the device clock.
 */
export function apiResendBatchEmail(batchId: string): Promise<ResendBatchEmailResponse> {
  return apiRequest<ResendBatchEmailResponse>(
    `/batches/${encodeURIComponent(batchId)}/resend-email`,
    { method: 'POST' },
  );
}

export function apiCreateReturn(body: CreateReturnRequest): Promise<CreateReturnResponse> {
  return apiRequest<CreateReturnResponse>('/returns', { method: 'POST', body });
}

// ---- Workflow A2 (Initialize) ----

/**
 * The first scan. Goes through the outbox like transfers and returns, so this direct
 * function exists for symmetry and for the sync worker's typing — the screen enqueues
 * rather than calling it.
 */
export function apiCreateInitialization(
  body: CreateInitializationRequest,
): Promise<CreateInitializationResponse> {
  return apiRequest<CreateInitializationResponse>('/initializations', { method: 'POST', body });
}

// ---- Admin console ----

export function apiAdminUsers(): Promise<AdminUsersResponse> {
  return apiRequest<AdminUsersResponse>('/admin/users');
}

export function apiAdminCreateUser(body: CreateUserRequest): Promise<AdminUserResponse> {
  return apiRequest<AdminUserResponse>('/admin/users', { method: 'POST', body });
}

export function apiAdminUpdateUser(
  id: string,
  body: UpdateUserRequest,
): Promise<AdminUserResponse> {
  return apiRequest<AdminUserResponse>(`/admin/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });
}

export function apiAdminProjectManagers(): Promise<AdminProjectManagersResponse> {
  return apiRequest<AdminProjectManagersResponse>('/admin/project-managers');
}

export function apiAdminCreateProjectManager(
  body: CreateProjectManagerRequest,
): Promise<AdminProjectManagerResponse> {
  return apiRequest<AdminProjectManagerResponse>('/admin/project-managers', {
    method: 'POST',
    body,
  });
}

export function apiAdminUpdateProjectManager(
  id: string,
  body: UpdateProjectManagerRequest,
): Promise<AdminProjectManagerResponse> {
  return apiRequest<AdminProjectManagerResponse>(
    `/admin/project-managers/${encodeURIComponent(id)}`,
    { method: 'PATCH', body },
  );
}

/** Correct a batch entered wrong. The server refuses anything the movement log
 *  contradicts, so a 400 here is information, not a bug. */
export function apiAdminUpdateBatch(
  id: string,
  body: UpdateBatchRequest,
): Promise<BatchDetailResponse> {
  return apiRequest<BatchDetailResponse>(`/admin/batches/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });
}

export function apiAdminBatchAmendments(id: string): Promise<BatchAmendmentsResponse> {
  return apiRequest<BatchAmendmentsResponse>(`/admin/batches/${encodeURIComponent(id)}/amendments`);
}

// ---- Admin: destructive deletes ----
//
// Each delete has a matching `…Impact` call. The screens ALWAYS fetch the impact
// first and show it in the confirmation: these routes remove batches, cylinders,
// movement history, signatures and delivery notes, and nothing that destructive
// should happen behind a button whose label is the only warning.

const enc = encodeURIComponent;

/**
 * Delete an account.
 *
 * Reports how many records the person authored, because the server keeps those under
 * their name rather than cascading into other clients' batches — the screen says so
 * instead of implying everything went.
 */
export function apiAdminDeleteUser(
  id: string,
): Promise<{ deleted: true; authoredRecordsKept: number }> {
  return apiRequest(`/admin/users/${enc(id)}`, { method: 'DELETE' });
}

export function apiAdminGasTypes(): Promise<AdminGasTypesResponse> {
  return apiRequest<AdminGasTypesResponse>('/admin/gas-types');
}

export function apiAdminCreateGasType(body: CreateGasTypeRequest): Promise<AdminGasTypeResponse> {
  return apiRequest<AdminGasTypeResponse>('/admin/gas-types', { method: 'POST', body });
}

export function apiAdminUpdateGasType(
  id: string,
  body: UpdateGasTypeRequest,
): Promise<AdminGasTypeResponse> {
  return apiRequest<AdminGasTypeResponse>(`/admin/gas-types/${enc(id)}`, { method: 'PATCH', body });
}

export function apiAdminGasTypeImpact(id: string): Promise<DeletionImpactResponse> {
  return apiRequest<DeletionImpactResponse>(`/admin/gas-types/${enc(id)}/impact`);
}

export function apiAdminDeleteGasType(id: string): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/gas-types/${enc(id)}`, { method: 'DELETE' });
}

/** Offer a supplier for a gas. Safe and reversible — see the route. */
export function apiAdminPairSupplier(
  gasTypeId: string,
  supplierId: string,
): Promise<AdminGasTypeResponse> {
  return apiRequest<AdminGasTypeResponse>(`/admin/gas-types/${enc(gasTypeId)}/suppliers`, {
    method: 'POST',
    body: { supplierId },
  });
}

export function apiAdminUnpairSupplier(
  gasTypeId: string,
  supplierId: string,
): Promise<AdminGasTypeResponse> {
  return apiRequest<AdminGasTypeResponse>(
    `/admin/gas-types/${enc(gasTypeId)}/suppliers/${enc(supplierId)}`,
    { method: 'DELETE' },
  );
}

export function apiAdminSuppliers(): Promise<AdminSuppliersResponse> {
  return apiRequest<AdminSuppliersResponse>('/admin/suppliers');
}

export function apiAdminCreateSupplier(
  body: CreateSupplierRequest,
): Promise<AdminSupplierResponse> {
  return apiRequest<AdminSupplierResponse>('/admin/suppliers', { method: 'POST', body });
}

export function apiAdminUpdateSupplier(
  id: string,
  body: UpdateSupplierRequest,
): Promise<AdminSupplierResponse> {
  return apiRequest<AdminSupplierResponse>(`/admin/suppliers/${enc(id)}`, {
    method: 'PATCH',
    body,
  });
}

export function apiAdminSupplierImpact(id: string): Promise<DeletionImpactResponse> {
  return apiRequest<DeletionImpactResponse>(`/admin/suppliers/${enc(id)}/impact`);
}

export function apiAdminDeleteSupplier(id: string): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/suppliers/${enc(id)}`, { method: 'DELETE' });
}

/** The active driver profiles — the sign-off picker. Cached for offline use by
 *  `driver/drivers.ts`. */
export function apiDrivers(): Promise<DriversResponse> {
  return apiRequest<DriversResponse>('/drivers');
}

export function apiAdminDrivers(): Promise<DriversResponse> {
  return apiRequest<DriversResponse>('/admin/drivers');
}

export function apiAdminCreateDriver(body: CreateDriverRequest): Promise<DriverResponse> {
  return apiRequest<DriverResponse>('/admin/drivers', { method: 'POST', body });
}

export function apiAdminUpdateDriver(
  id: string,
  body: UpdateDriverRequest,
): Promise<DriverResponse> {
  return apiRequest<DriverResponse>(`/admin/drivers/${enc(id)}`, { method: 'PATCH', body });
}

export function apiAdminDriverImpact(id: string): Promise<DriverImpactResponse> {
  return apiRequest<DriverImpactResponse>(`/admin/drivers/${enc(id)}/impact`);
}

export function apiAdminDeleteDriver(id: string): Promise<DriverImpactResponse> {
  return apiRequest<DriverImpactResponse>(`/admin/drivers/${enc(id)}`, { method: 'DELETE' });
}

export function apiAdminClients(): Promise<AdminClientsResponse> {
  return apiRequest<AdminClientsResponse>('/admin/clients');
}

/**
 * Add a client, and usually its first location.
 *
 * A name already in the directory comes back 409 with `details` naming the existing
 * client and its places, so the screen can ask "add Durban to the existing McCains?"
 * and re-post with `attachToExisting`. That round trip is what stops two people
 * typing McCains from creating two McCains.
 */
export function apiAdminCreateClient(body: CreateClientRequest): Promise<AdminClientResponse> {
  return apiRequest<AdminClientResponse>('/admin/clients', { method: 'POST', body });
}

export function apiAdminUpdateClient(
  id: string,
  body: UpdateClientRequest,
): Promise<AdminClientResponse> {
  return apiRequest<AdminClientResponse>(`/admin/clients/${enc(id)}`, { method: 'PATCH', body });
}

export function apiAdminProjects(): Promise<AdminProjectsResponse> {
  return apiRequest<AdminProjectsResponse>('/admin/projects');
}

/** One batch on its own — the project, client and sites stay. */
export function apiAdminBatchImpact(id: string): Promise<DeletionImpactResponse> {
  return apiRequest<DeletionImpactResponse>(`/admin/batches/${enc(id)}/impact`);
}

export function apiAdminDeleteBatch(id: string): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/batches/${enc(id)}`, { method: 'DELETE' });
}

export function apiAdminProjectImpact(id: string): Promise<DeletionImpactResponse> {
  return apiRequest<DeletionImpactResponse>(`/admin/projects/${enc(id)}/impact`);
}

export function apiAdminDeleteProject(id: string): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/projects/${enc(id)}`, { method: 'DELETE' });
}

/** Delete a project manager. Reports what was kept — see the route. */
export function apiAdminDeleteProjectManager(
  id: string,
): Promise<{ deleted: true; authoredRecordsKept: number }> {
  return apiRequest(`/admin/project-managers/${enc(id)}`, { method: 'DELETE' });
}

export function apiAdminClientImpact(id: string): Promise<DeletionImpactResponse> {
  return apiRequest<DeletionImpactResponse>(`/admin/clients/${enc(id)}/impact`);
}

export function apiAdminDeleteClient(id: string): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/clients/${enc(id)}`, { method: 'DELETE' });
}

export function apiAdminLocationImpact(
  clientId: string,
  siteId: string,
): Promise<DeletionImpactResponse> {
  return apiRequest<DeletionImpactResponse>(
    `/admin/clients/${enc(clientId)}/locations/${enc(siteId)}/impact`,
  );
}

export function apiAdminDeleteLocation(
  clientId: string,
  siteId: string,
): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/clients/${enc(clientId)}/locations/${enc(siteId)}`, {
    method: 'DELETE',
  });
}

/** Every location of a client, keeping the client. */
export function apiAdminDeleteAllLocations(clientId: string): Promise<DeletionResponse> {
  return apiRequest<DeletionResponse>(`/admin/clients/${enc(clientId)}/locations`, {
    method: 'DELETE',
  });
}

// ---- M5 audit trail ----

/** One cylinder's movement chain, looked up by the serial printed on its label. */
export function apiCylinderHistory(serialCode: string): Promise<CylinderHistoryResponse> {
  return apiRequest<CylinderHistoryResponse>(
    `/cylinders/${encodeURIComponent(serialCode)}/history`,
  );
}

/** Every hop any cylinder in one batch made, newest first. */
export function apiBatchHistory(batchId: string): Promise<BatchHistoryResponse> {
  return apiRequest<BatchHistoryResponse>(`/batches/${encodeURIComponent(batchId)}/history`);
}

/** The History feed: every change to any batch, newest first. */
export function apiHistoryFeed(
  query: Partial<HistoryFeedQuery> = {},
): Promise<HistoryFeedResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return apiRequest<HistoryFeedResponse>(`/history${qs ? `?${qs}` : ''}`);
}

/** One change, in full — its serials and its photo's stamp. */
export function apiHistoryEvent(kind: string, recordId: string): Promise<BatchEventDetailResponse> {
  return apiRequest<BatchEventDetailResponse>(
    `/history/events/${encodeURIComponent(kind)}/${encodeURIComponent(recordId)}`,
  );
}

/**
 * One photo's bytes, fetched only when an event is opened.
 *
 * Base64 through the ordinary authenticated fetch rather than an `<Image>` pointing at
 * a URL: every call to this API needs an `Authorization` header, and an `<Image>` on
 * react-native-web is a plain `<img src>` that cannot send one. See the route.
 */
export function apiBatchPhoto(photoId: string): Promise<BatchPhotoImageResponse> {
  return apiRequest<BatchPhotoImageResponse>(`/batch-photos/${encodeURIComponent(photoId)}`);
}
