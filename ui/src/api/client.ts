import type {
  DecisionListQuery,
  DecisionPage,
  FactDetail,
  FactListPage,
  FactListQuery,
  FactSearchPage,
  FactSearchQuery,
  Handoff,
  PlanSection,
  ReviewDetail,
  ReviewListQuery,
  ReviewPage,
  SearchQuery,
  SearchResults,
  SessionDetail,
  SessionListQuery,
  SessionLogPage,
  SessionLogQuery,
  SessionPage,
  TaskContext,
  TaskListQuery,
  TaskPage,
  ViewerDecisionDetail,
  ViewerDoctorHealResult,
  ViewerDoctorReport,
  ViewerHealth,
  ViewerOverview,
  ViewerPlanList,
  ViewerRequirementList,
  ViewerResume,
  ViewerTaskDetail,
} from './types'

export type QueryValue = string | number | boolean | null | undefined
export type QueryParams = Record<string, QueryValue>

export type ViewerFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type ViewerApiClientOptions = {
  token: string
  baseUrl?: string
  fetchImpl?: ViewerFetch
}

export function apiErrorGuidance(status: number | null, code: string): string | undefined {
  if (code === 'missing-token' || status === 401) {
    return 'The viewer token is missing or was rejected. Reopen the viewer using the URL printed by the viewer CLI; it includes the per-launch ?t= token.'
  }
  if (status === 403) {
    return 'The viewer only accepts loopback Host headers. Open the loopback URL printed by the viewer CLI (http://127.0.0.1:<port>/...).'
  }
  if (status === 409 || code === 'db-busy') {
    return 'The database is busy or locked. Wait for the competing connection to finish, then retry.'
  }
  return undefined
}

export class ViewerApiError extends Error {
  readonly status: number | null
  readonly code: string
  readonly guidance: string | undefined

  constructor(options: {
    status: number | null
    code: string
    message: string
    guidance?: string | undefined
  }) {
    super(options.message)
    this.name = 'ViewerApiError'
    this.status = options.status
    this.code = options.code
    this.guidance = options.guidance
  }
}

export function describeViewerError(error: unknown): { message: string; guidance: string | null } {
  if (error instanceof ViewerApiError) {
    return {
      message: error.message,
      guidance: error.guidance ?? apiErrorGuidance(error.status, error.code) ?? null,
    }
  }
  if (error instanceof Error) {
    return { message: error.message, guidance: null }
  }
  if (typeof error === 'string') {
    return { message: error, guidance: null }
  }
  return { message: 'An unexpected error occurred.', guidance: null }
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value)
}

function buildUrl(baseUrl: string, path: string, query?: QueryParams): string {
  const params = new URLSearchParams()
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue
      params.set(key, String(value))
    }
  }
  const search = params.toString()
  return `${baseUrl}${path}${search.length > 0 ? `?${search}` : ''}`
}

type JsonShape = { error?: { code?: unknown; message?: unknown } }

export class ViewerApiClient {
  private readonly token: string
  private readonly baseUrl: string
  private readonly fetchImpl: ViewerFetch

  constructor(options: ViewerApiClientOptions) {
    this.token = options.token
    this.baseUrl = options.baseUrl ?? ''
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  }

  private async request(
    path: string,
    options: { method?: string; query?: QueryParams; signal?: AbortSignal; accept?: string } = {},
  ): Promise<Response> {
    if (this.token.length === 0) {
      throw new ViewerApiError({
        status: null,
        code: 'missing-token',
        message: 'No viewer token is stored in memory.',
        guidance: apiErrorGuidance(null, 'missing-token'),
      })
    }
    const url = buildUrl(this.baseUrl, path, options.query)
    const headers: Record<string, string> = {
      Accept: options.accept ?? 'application/json',
      'X-Viewer-Token': this.token,
    }
    const init: RequestInit = { method: options.method ?? 'GET', headers }
    if (options.signal !== undefined) init.signal = options.signal
    const response = await this.fetchImpl(url, init)
    if (!response.ok) {
      throw await this.errorFromResponse(response)
    }
    return response
  }

  private async errorFromResponse(response: Response): Promise<ViewerApiError> {
    let code = `http-${response.status}`
    let message = response.statusText || `Viewer request failed with status ${response.status}`
    try {
      const body = (await response.json()) as JsonShape
      const envelope = body?.error
      if (typeof envelope?.code === 'string' && envelope.code.length > 0) code = envelope.code
      if (typeof envelope?.message === 'string' && envelope.message.length > 0) {
        message = envelope.message
      }
    } catch {
      void 0
    }
    return new ViewerApiError({
      status: response.status,
      code,
      message,
      guidance: apiErrorGuidance(response.status, code),
    })
  }

  private async getJson<T>(path: string, query?: QueryParams, signal?: AbortSignal): Promise<T> {
    const response = await this.request(path, {
      ...(query ? { query } : {}),
      ...(signal ? { signal } : {}),
    })
    try {
      return (await response.json()) as T
    } catch {
      throw new ViewerApiError({
        status: response.status,
        code: 'invalid-response',
        message: 'The viewer API returned a response that was not valid JSON.',
      })
    }
  }

  private async postJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await this.request(path, {
      method: 'POST',
      ...(signal ? { signal } : {}),
    })
    try {
      return (await response.json()) as T
    } catch {
      throw new ViewerApiError({
        status: response.status,
        code: 'invalid-response',
        message: 'The viewer API returned a response that was not valid JSON.',
      })
    }
  }

  private async getText(path: string, signal?: AbortSignal): Promise<string> {
    const response = await this.request(path, {
      accept: 'text/markdown',
      ...(signal ? { signal } : {}),
    })
    return response.text()
  }

  health(signal?: AbortSignal): Promise<ViewerHealth> {
    return this.getJson<ViewerHealth>('/api/health', undefined, signal)
  }

  overview(signal?: AbortSignal): Promise<ViewerOverview> {
    return this.getJson<ViewerOverview>('/api/overview', undefined, signal)
  }

  resume(signal?: AbortSignal): Promise<ViewerResume> {
    return this.getJson<ViewerResume>('/api/resume', undefined, signal)
  }

  tasks(query: TaskListQuery = {}, signal?: AbortSignal): Promise<TaskPage> {
    return this.getJson<TaskPage>(
      '/api/tasks',
      {
        status: query.status,
        includeArchived: query.includeArchived,
        limit: query.limit,
        cursor: query.cursor,
      },
      signal,
    )
  }

  task(id: string, signal?: AbortSignal): Promise<ViewerTaskDetail> {
    return this.getJson<ViewerTaskDetail>(`/api/tasks/${encodePathSegment(id)}`, undefined, signal)
  }

  taskContext(id: string, budget?: number, signal?: AbortSignal): Promise<TaskContext> {
    return this.getJson<TaskContext>(
      `/api/tasks/${encodePathSegment(id)}/context`,
      { budget },
      signal,
    )
  }

  handoff(signal?: AbortSignal): Promise<Handoff> {
    return this.getJson<Handoff>('/api/handoff', undefined, signal)
  }

  plan(signal?: AbortSignal): Promise<ViewerPlanList> {
    return this.getJson<ViewerPlanList>('/api/plan', undefined, signal)
  }

  planExport(signal?: AbortSignal): Promise<string> {
    return this.getText('/api/plan/export', signal)
  }

  planSection(id: string, signal?: AbortSignal): Promise<PlanSection> {
    return this.getJson<PlanSection>(`/api/plan/${encodePathSegment(id)}`, undefined, signal)
  }

  decisions(query: DecisionListQuery = {}, signal?: AbortSignal): Promise<DecisionPage> {
    return this.getJson<DecisionPage>(
      '/api/decisions',
      {
        history: query.history,
        limit: query.limit,
        cursor: query.cursor,
      },
      signal,
    )
  }

  decision(ref: string, signal?: AbortSignal): Promise<ViewerDecisionDetail> {
    return this.getJson<ViewerDecisionDetail>(
      `/api/decisions/${encodePathSegment(ref)}`,
      undefined,
      signal,
    )
  }

  facts(query: FactListQuery = {}, signal?: AbortSignal): Promise<FactListPage> {
    return this.getJson<FactListPage>(
      '/api/facts',
      {
        limit: query.limit,
        cursor: query.cursor,
        includeHistory: query.includeHistory,
      },
      signal,
    )
  }

  searchFacts(query: FactSearchQuery, signal?: AbortSignal): Promise<FactSearchPage> {
    return this.getJson<FactSearchPage>(
      '/api/facts/search',
      {
        q: query.q,
        limit: query.limit,
        cursor: query.cursor,
        includeHistory: query.includeHistory,
      },
      signal,
    )
  }

  fact(ref: string, signal?: AbortSignal): Promise<FactDetail> {
    return this.getJson<FactDetail>(`/api/facts/${encodePathSegment(ref)}`, undefined, signal)
  }

  requirements(signal?: AbortSignal): Promise<ViewerRequirementList> {
    return this.getJson<ViewerRequirementList>('/api/requirements', undefined, signal)
  }

  sessions(query: SessionListQuery = {}, signal?: AbortSignal): Promise<SessionPage> {
    return this.getJson<SessionPage>(
      '/api/sessions',
      {
        state: query.state,
        taskId: query.taskId,
        limit: query.limit,
        cursor: query.cursor,
      },
      signal,
    )
  }

  session(id: string, signal?: AbortSignal): Promise<SessionDetail> {
    return this.getJson<SessionDetail>(`/api/sessions/${encodePathSegment(id)}`, undefined, signal)
  }

  sessionLog(query: SessionLogQuery = {}, signal?: AbortSignal): Promise<SessionLogPage> {
    return this.getJson<SessionLogPage>(
      '/api/session-log',
      {
        limit: query.limit,
        cursor: query.cursor,
        taskId: query.taskId,
        session: query.session,
      },
      signal,
    )
  }

  reviews(query: ReviewListQuery = {}, signal?: AbortSignal): Promise<ReviewPage> {
    return this.getJson<ReviewPage>(
      '/api/reviews',
      {
        taskId: query.taskId,
        phase: query.phase,
        limit: query.limit,
        cursor: query.cursor,
      },
      signal,
    )
  }

  review(ref: string, signal?: AbortSignal): Promise<ReviewDetail> {
    return this.getJson<ReviewDetail>(`/api/reviews/${encodePathSegment(ref)}`, undefined, signal)
  }

  doctor(signal?: AbortSignal): Promise<ViewerDoctorReport> {
    return this.getJson<ViewerDoctorReport>('/api/doctor', undefined, signal)
  }

  healDoctor(signal?: AbortSignal): Promise<ViewerDoctorHealResult> {
    return this.postJson<ViewerDoctorHealResult>('/api/doctor/heal', signal)
  }

  search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResults> {
    return this.getJson<SearchResults>('/api/search', { q: query.q, limit: query.limit }, signal)
  }
}
