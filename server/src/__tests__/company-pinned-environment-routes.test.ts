import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const PIN_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ENV_ID = "33333333-3333-4333-8333-333333333333";

const mockCompanyService = vi.hoisted(() => ({
  list: vi.fn(),
  stats: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  archive: vi.fn(),
  remove: vi.fn(),
}));

const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => ({ ensureMembership: vi.fn() }),
  agentService: () => ({ getById: vi.fn() }),
  budgetService: () => ({ upsertPolicy: vi.fn() }),
  companyArtifactsService: () => ({ list: vi.fn() }),
  companyPortabilityService: () => ({}),
  companyService: () => mockCompanyService,
  environmentService: () => mockEnvironmentService,
  feedbackService: () => ({}),
  instanceSettingsService: () => ({ getExperimental: vi.fn() }),
  logActivity: mockLogActivity,
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

function company(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-21T00:00:00.000Z");
  return {
    id: COMPANY_ID,
    name: "BuenoNetworks",
    description: null,
    status: "active",
    issuePrefix: "BUE",
    issueCounter: 0,
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    requireBoardApprovalForNewAgents: true,
    requiredEnvironmentId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function boardActor(isInstanceAdmin: boolean) {
  return {
    type: "board",
    userId: "user-1",
    source: "session",
    companyIds: [COMPANY_ID],
    memberships: [{ companyId: COMPANY_ID, membershipRole: "owner", status: "active" }],
    isInstanceAdmin,
  };
}

async function createApp(actor: Record<string, unknown>) {
  const [{ companyRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/companies.js")>("../routes/companies.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api/companies", companyRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("PATCH /api/companies/:companyId requiredEnvironmentId", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockCompanyService.getById.mockResolvedValue(company());
    mockCompanyService.update.mockImplementation(async (_id: string, body: Record<string, unknown>) =>
      company(body));
    mockEnvironmentService.getById.mockImplementation(async (id: string) =>
      id === PIN_ID ? { id: PIN_ID, name: "Bueno runner", driver: "ssh", status: "active", config: {} } : null);
  });

  it("refuses a company owner who is not an instance admin", async () => {
    const app = await createApp(boardActor(false));
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}`)
      .send({ requiredEnvironmentId: PIN_ID });
    expect(res.status).toBe(403);
    expect(mockCompanyService.update).not.toHaveBeenCalled();
  });

  it("refuses an owner clearing an existing pin", async () => {
    mockCompanyService.getById.mockResolvedValue(company({ requiredEnvironmentId: PIN_ID }));
    const app = await createApp(boardActor(false));
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}`)
      .send({ requiredEnvironmentId: null });
    expect(res.status).toBe(403);
    expect(mockCompanyService.update).not.toHaveBeenCalled();
  });

  it("lets an owner save settings that round-trip the unchanged pin", async () => {
    mockCompanyService.getById.mockResolvedValue(company({ requiredEnvironmentId: PIN_ID }));
    const app = await createApp(boardActor(false));
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}`)
      .send({ requiredEnvironmentId: PIN_ID, description: "x" });
    expect(res.status).toBe(200);
  });

  it("lets an instance admin pin the company", async () => {
    const app = await createApp(boardActor(true));
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}`)
      .send({ requiredEnvironmentId: PIN_ID });
    expect(res.status).toBe(200);
    expect(mockCompanyService.update).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ requiredEnvironmentId: PIN_ID }),
      expect.anything(),
    );
    expect(res.body.requiredEnvironmentId).toBe(PIN_ID);
  });

  it("rejects pinning to a missing environment", async () => {
    const app = await createApp(boardActor(true));
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}`)
      .send({ requiredEnvironmentId: OTHER_ENV_ID });
    expect(res.status).toBe(422);
    expect(mockCompanyService.update).not.toHaveBeenCalled();
  });

  it("rejects pinning to an archived environment", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: PIN_ID, name: "Bueno runner", driver: "ssh", status: "archived", config: {},
    });
    const app = await createApp(boardActor(true));
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}`)
      .send({ requiredEnvironmentId: PIN_ID });
    expect(res.status).toBe(422);
    expect(mockCompanyService.update).not.toHaveBeenCalled();
  });
});
