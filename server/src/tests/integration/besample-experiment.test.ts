import request from 'supertest';

// ------------------------------------------------------------------------------------
// External / environment mocks
// ------------------------------------------------------------------------------------
// Meta CAPI must never hit the network in tests.
jest.mock('../../controllers/meta', () => ({
  sendMetaEvent: jest.fn().mockResolvedValue({ success: true }),
}));

// GetStatementsWeighted uses MySQL-only `RAND()`; stub it for the SQLite test DB.
jest.mock('../../survey/treatments/weighted-random.treatment', () => ({
  GetStatementsWeighted: jest.fn().mockResolvedValue({
    answer: [{ id: 1, statement: 'Mock random statement' }],
  }),
}));

// Skip the date-based daily experiment so it doesn't interfere with these
// besample-focused assertions (its own behavior is covered separately).
jest.mock('../../survey/experiments/daily.experiment', () => ({
  __esModule: true,
  default: {
    experimentName: 'daily-experiment',
    treatments: [{ params: {}, function: jest.fn(), validity: () => true }],
    treatmentAssigner: jest.fn().mockResolvedValue(null),
  },
}));

// GetStatementById reads statements from the DB; return the requested ids as-is
// so we can assert exactly which active set was served without seeding text.
jest.mock('../../survey/treatments/statement-by-id.treatment', () => ({
  GetStatementById: jest.fn(async ({ ids }: { ids: number[] }) => ({
    id: `ids:${ids}`,
    description: 'GetStatementById (mock)',
    answer: (ids || []).map((id) => ({ id, statement: `Statement ${id}` })),
  })),
}));

import app from '../../server';
import db from '../../db/models';
import { _resetGlobalOrderCacheForTests } from '../../survey/experiments/utils/besample-matrix';

const STATEMENT_FIXTURE = {
  statementSource: 'test',
  origLanguage: 'en',
  published: true,
};

describe('Besample dynamic-frontier country experiment', () => {
  beforeAll(async () => {
    await db.sequelize.sync({ force: true });
  });

  afterAll(async () => {
    await db.sequelize.close();
  });

  beforeEach(async () => {
    await db.experiments.destroy({ where: {} });
    await db.statementcountryratings.destroy({ where: {} });
    await db.statements.destroy({ where: {} });
    // The global row-priority order is cached in-process (see
    // besample-matrix.ts); force a recompute against each test's own fixtures.
    _resetGlobalOrderCacheForTests();
  });

  const getStatements = (query: Record<string, unknown>) =>
    request(app).get('/api/experiments').query(query);

  const experimentInfoFor = async (sessionId: string) => {
    const row = await db.experiments.findOne({ where: { sessionId } });
    return row?.get('experimentInfo') as
      | {
          countryCode?: string;
          countrySource?: string;
          viewerCountry?: string;
          params?: { ids?: number[] };
        }
      | undefined;
  };

  const seedStatements = async (n: number) =>
    db.statements.bulkCreate(
      Array.from({ length: n }, (_, i) => ({
        ...STATEMENT_FIXTURE,
        statement: `Statement ${i + 1}`,
      })),
    );

  it('assigns the highest row-priority, not-yet-filled statements for the resolved country', async () => {
    const created = await seedStatements(5);
    const ids = created.map((row) => row.get('id') as number);
    const [s1, s2] = ids;

    // Egypt: s1 near threshold (remaining 1), s2 already filled (remaining 0).
    // The rest are untouched (remaining 10). Every other tracked country has
    // no row at all -> remaining 10 there too.
    await db.statementcountryratings.bulkCreate([
      { statementId: s1, countryCode: '818', confirmedCount: 9 },
      { statementId: s2, countryCode: '818', confirmedCount: 10 },
    ]);

    const res = await getStatements({ sessionId: 'egypt-a', tc: '818' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('country-sampling');

    const info = await experimentInfoFor('egypt-a');
    expect(info?.countryCode).toBe('818');
    // s2 is filled for Egypt -> excluded. s1 (lowest remaining global rank
    // among Egypt-eligible statements) comes first.
    expect(info?.params?.ids?.[0]).toBe(s1);
    expect(info?.params?.ids).not.toContain(s2);
  });

  it("zero-pads the tc code so '76' resolves to Brazil", async () => {
    await seedStatements(1);

    const res = await getStatements({ sessionId: 'brazil-a', tc: '76' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('country-sampling');

    const info = await experimentInfoFor('brazil-a');
    expect(info?.countryCode).toBe('076');
  });

  it('falls back to the default experiment when tc is missing', async () => {
    await seedStatements(1);

    const res = await getStatements({ sessionId: 'no-country' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('default');
  });

  it('falls back to the default experiment when tc is not a country and there is no viewer country', async () => {
    await seedStatements(1);

    const res = await getStatements({ sessionId: 'placeholder', tc: '999' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('default');
  });

  it('assigns a Besample country outside the original 16 from tc', async () => {
    const created = await seedStatements(2);

    const res = await getStatements({ sessionId: 'france', tc: '250' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('country-sampling');

    const info = await experimentInfoFor('france');
    expect(info?.countryCode).toBe('250');
    expect(info?.countrySource).toBe('tc');
    expect(info?.params?.ids).toEqual(created.map((row) => row.get('id')));
  });

  it('samples an organic participant by their CloudFront viewer country', async () => {
    await seedStatements(2);

    const res = await request(app)
      .get('/api/experiments')
      .set('CloudFront-Viewer-Country', 'DE')
      .query({ sessionId: 'organic-de' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('country-sampling');

    const info = await experimentInfoFor('organic-de');
    expect(info?.countryCode).toBe('276');
    expect(info?.countrySource).toBe('geo');
    expect(info?.viewerCountry).toBe('DE');
  });

  it("falls back to the default experiment once a country's queue is fully drained", async () => {
    const created = await seedStatements(2);
    await db.statementcountryratings.bulkCreate(
      created.map((row) => ({
        statementId: row.get('id') as number,
        countryCode: '818',
        confirmedCount: 10,
      })),
    );

    const res = await getStatements({ sessionId: 'egypt-full', tc: '818' });
    expect(res.status).toBe(200);
    expect(res.body.experimentType).toBe('default');
  });

  it('reserves an in-flight statement so a concurrent session does not also get it', async () => {
    const [row] = await seedStatements(1);
    const statementId = row.get('id') as number;
    await db.statementcountryratings.create({
      statementId,
      countryCode: '818',
      confirmedCount: 9, // remaining 1
    });

    const first = await getStatements({ sessionId: 'egypt-first', tc: '818' });
    expect(first.status).toBe(200);
    expect(first.body.experimentType).toBe('country-sampling');
    expect((await experimentInfoFor('egypt-first'))?.params?.ids).toEqual([
      statementId,
    ]);

    // The only Egypt-eligible statement is now reserved (pending) by the
    // first, still-unfinished session -> a second session gets nothing for
    // Egypt and falls back to default.
    const second = await getStatements({
      sessionId: 'egypt-second',
      tc: '818',
    });
    expect(second.status).toBe(200);
    expect(second.body.experimentType).toBe('default');
  });

  it('reopens a reservation once the in-flight session times out (45 min)', async () => {
    const [row] = await seedStatements(1);
    const statementId = row.get('id') as number;
    await db.statementcountryratings.create({
      statementId,
      countryCode: '818',
      confirmedCount: 9,
    });

    const first = await getStatements({ sessionId: 'egypt-stale', tc: '818' });
    expect(first.status).toBe(200);
    expect(first.body.experimentType).toBe('country-sampling');

    // Age the unfinished assignment well past the 45-minute session TTL.
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);
    await db.experiments.update(
      { createdAt: longAgo },
      { where: { experimentType: 'country-sampling', finished: false } },
    );

    const second = await getStatements({ sessionId: 'egypt-fresh', tc: '818' });
    expect(second.status).toBe(200);
    expect(second.body.experimentType).toBe('country-sampling');
    expect((await experimentInfoFor('egypt-fresh'))?.params?.ids).toEqual([
      statementId,
    ]);
  });

  it('bumps confirmedCount for the assigned statements once the survey finishes', async () => {
    const [row] = await seedStatements(1);
    const statementId = row.get('id') as number;
    await db.statementcountryratings.create({
      statementId,
      countryCode: '818',
      confirmedCount: 9,
    });

    const assigned = await getStatements({
      sessionId: 'egypt-complete',
      tc: '818',
    });
    expect(assigned.status).toBe(200);

    const experimentRow = await db.experiments.findOne({
      where: { sessionId: 'egypt-complete' },
    });

    const done = await request(app)
      .post('/api/experiments/save')
      .send({ experimentId: experimentRow?.get('id') });
    expect(done.status).toBe(200);

    const rating = await db.statementcountryratings.findOne({
      where: { statementId, countryCode: '818' },
    });
    expect(rating?.get('confirmedCount')).toBe(10);
  });

  it('does not re-assign a second country-sampling experiment once the session already finished one (revisit via the same tc URL)', async () => {
    const [row] = await seedStatements(1);
    const statementId = row.get('id') as number;
    await db.statementcountryratings.create({
      statementId,
      countryCode: '818',
      confirmedCount: 9,
    });

    const sessionId = 'egypt-revisit';

    // First visit: gets assigned and finishes the survey.
    const first = await getStatements({ sessionId, tc: '818' });
    expect(first.body.experimentType).toBe('country-sampling');

    const experimentRow = await db.experiments.findOne({
      where: { sessionId },
    });
    const done = await request(app)
      .post('/api/experiments/save')
      .send({ experimentId: experimentRow?.get('id') });
    expect(done.status).toBe(200);

    // Revisit with the same URL/session (e.g. back button or reload after
    // finishing) -- there is no unfinished experiment to resume, so this
    // reaches the assigner again. It must not mint a second country-sampling
    // experiment for a session that already completed one.
    const second = await getStatements({ sessionId, tc: '818' });
    expect(second.status).toBe(200);
    expect(second.body.isResumed).toBeUndefined();
    expect(second.body.experimentType).not.toBe('country-sampling');

    const experimentCount = await db.experiments.count({
      where: { sessionId, experimentType: 'country-sampling' },
    });
    expect(experimentCount).toBe(1);
  });

  it('does not bump assignedCount/reservation twice when resuming an unfinished experiment', async () => {
    const [row] = await seedStatements(1);
    const statementId = row.get('id') as number;
    await db.statementcountryratings.create({
      statementId,
      countryCode: '818',
      confirmedCount: 9,
    });

    const sessionId = 'egypt-refresh';
    const first = await getStatements({ sessionId, tc: '818' });
    expect(first.body.experimentType).toBe('country-sampling');

    const resumed = await getStatements({ sessionId, tc: '818' });
    expect(resumed.body.isResumed).toBe(true);

    const experimentCount = await db.experiments.count({
      where: { sessionId },
    });
    expect(experimentCount).toBe(1);
  });

  describe('reservation release (staleSwept) for tc and geo assignments', () => {
    const assignGeo = (sessionId: string, viewerCountry = 'DE') =>
      request(app)
        .get('/api/experiments')
        .set('CloudFront-Viewer-Country', viewerCountry)
        .query({ sessionId });

    const save = async (sessionId: string) => {
      const row = await db.experiments.findOne({ where: { sessionId } });
      return request(app)
        .post('/api/experiments/save')
        .send({ experimentId: row?.get('id') });
    };

    const cell = async (statementId: number, countryCode: string) => {
      const row = await db.statementcountryratings.findOne({
        where: { statementId, countryCode },
      });
      return {
        confirmed: row?.get('confirmedCount') as number,
        pending: row?.get('pendingCount') as number,
      };
    };

    const ageUnfinished = () =>
      db.experiments.update(
        { createdAt: new Date(Date.now() - 60 * 60 * 1000) },
        { where: { experimentType: 'country-sampling', finished: false } },
      );

    // Germany cell with room for exactly one more rating.
    const seedOneOpenGermanCell = async () => {
      const [row] = await seedStatements(1);
      const statementId = row.get('id') as number;
      await db.statementcountryratings.create({
        statementId,
        countryCode: '276',
        confirmedCount: 9,
      });
      return statementId;
    };

    it('sweeps an abandoned geo assignment and marks it staleSwept', async () => {
      const statementId = await seedOneOpenGermanCell();

      await assignGeo('geo-abandoned');
      expect(await cell(statementId, '276')).toEqual({
        confirmed: 9,
        pending: 1,
      });

      await ageUnfinished();
      const next = await assignGeo('geo-next');
      expect(next.body.experimentType).toBe('country-sampling');

      const swept = await db.experiments.findOne({
        where: { sessionId: 'geo-abandoned' },
      });
      expect(swept?.get('staleSwept')).toBe(true);
      // Released for the abandoned session, re-reserved by the next one.
      expect(await cell(statementId, '276')).toEqual({
        confirmed: 9,
        pending: 1,
      });
    });

    it("a geo participant finishing after the sweep does not free the next session's slot", async () => {
      const statementId = await seedOneOpenGermanCell();

      await assignGeo('geo-late');
      await ageUnfinished();
      await assignGeo('geo-holder'); // sweeps geo-late, takes the slot

      expect((await save('geo-late')).status).toBe(200);
      expect(await cell(statementId, '276')).toEqual({
        confirmed: 9,
        pending: 1,
      });

      // The slot is still held, so a third session can't overfill the cell.
      const third = await assignGeo('geo-third');
      expect(third.body.experimentType).not.toBe('country-sampling');
    });

    it("a repeated save of a finished geo assignment does not free another session's slot", async () => {
      const [row] = await seedStatements(1);
      const statementId = row.get('id') as number;
      await db.statementcountryratings.create({
        statementId,
        countryCode: '276',
        confirmedCount: 8, // room for two in-flight sessions
      });

      await assignGeo('geo-repeat');
      await assignGeo('geo-other');
      expect(await cell(statementId, '276')).toEqual({
        confirmed: 8,
        pending: 2,
      });

      expect((await save('geo-repeat')).status).toBe(200);
      expect(await cell(statementId, '276')).toEqual({
        confirmed: 8,
        pending: 1,
      });

      expect((await save('geo-repeat')).status).toBe(200);
      expect(await cell(statementId, '276')).toEqual({
        confirmed: 8,
        pending: 1,
      });
    });

    it('a repeated save of a finished tc assignment counts its ratings once', async () => {
      const [row] = await seedStatements(1);
      const statementId = row.get('id') as number;
      await db.statementcountryratings.create({
        statementId,
        countryCode: '818',
        confirmedCount: 5,
      });

      await getStatements({ sessionId: 'tc-repeat', tc: '818' });
      expect((await save('tc-repeat')).status).toBe(200);
      expect((await save('tc-repeat')).status).toBe(200);

      expect(await cell(statementId, '818')).toEqual({
        confirmed: 6,
        pending: 0,
      });
    });
  });

  // Rows from before the rename -- or written by the old task during a rolling
  // deploy -- still say 'besample-sampling' and still hold reservations.
  describe("rows with the pre-rename 'besample-sampling' label", () => {
    // A legacy in-flight row holding the only open German slot.
    const seedLegacyReservation = async (
      sessionId: string,
      info: Record<string, unknown> = { countrySource: 'geo' },
      createdAt = new Date(),
    ) => {
      const [row] = await seedStatements(1);
      const statementId = row.get('id') as number;
      await db.statementcountryratings.create({
        statementId,
        countryCode: '276',
        confirmedCount: 9,
        pendingCount: 1,
      });
      const experiment = await db.experiments.create({
        sessionId,
        experimentId: `legacy-${sessionId}`,
        experimentType: 'besample-sampling',
        experimentInfo: {
          countryCode: '276',
          params: { ids: [statementId] },
          ...info,
        },
        statementList: [{ id: statementId, statement: 'Statement 1' }],
        finished: false,
      });
      // createdAt can't be set through create(); age it afterwards.
      await db.experiments.update(
        { createdAt },
        { where: { id: experiment.get('id') as number } },
      );
      return { statementId, experimentId: experiment.get('id') as number };
    };

    const germanCell = async (statementId: number) => {
      const row = await db.statementcountryratings.findOne({
        where: { statementId, countryCode: '276' },
      });
      return {
        confirmed: row?.get('confirmedCount'),
        pending: row?.get('pendingCount'),
      };
    };

    const assignGeo = (sessionId: string) =>
      request(app)
        .get('/api/experiments')
        .set('CloudFront-Viewer-Country', 'DE')
        .query({ sessionId });

    it('sweeps an abandoned legacy row and hands its slot to a new country-sampling session', async () => {
      const { statementId } = await seedLegacyReservation(
        'legacy-abandoned',
        { countrySource: 'geo' },
        new Date(Date.now() - 60 * 60 * 1000),
      );

      const next = await assignGeo('after-rename');
      expect(next.body.experimentType).toBe('country-sampling');
      expect((await experimentInfoFor('after-rename'))?.params?.ids).toEqual([
        statementId,
      ]);

      const legacy = await db.experiments.findOne({
        where: { sessionId: 'legacy-abandoned' },
      });
      expect(legacy?.get('staleSwept')).toBe(true);
      expect(await germanCell(statementId)).toEqual({
        confirmed: 9,
        pending: 1,
      });
    });

    it('releases a legacy geo row on completion', async () => {
      const { statementId, experimentId } =
        await seedLegacyReservation('legacy-geo-done');

      const done = await request(app)
        .post('/api/experiments/save')
        .send({ experimentId });
      expect(done.status).toBe(200);
      expect(await germanCell(statementId)).toEqual({
        confirmed: 9,
        pending: 0,
      });
    });

    it('counts a legacy tc row (no countrySource) on completion', async () => {
      const { statementId, experimentId } = await seedLegacyReservation(
        'legacy-tc-done',
        {},
      );

      await request(app).post('/api/experiments/save').send({ experimentId });
      expect(await germanCell(statementId)).toEqual({
        confirmed: 10,
        pending: 0,
      });
    });

    it('does not give a session a second assignment after a legacy one', async () => {
      const { experimentId } = await seedLegacyReservation('legacy-revisit');
      await request(app).post('/api/experiments/save').send({ experimentId });
      await seedStatements(1); // fresh work, so only the guard can stop it

      const revisit = await assignGeo('legacy-revisit');
      expect(revisit.status).toBe(200);
      expect(revisit.body.experimentType).not.toBe('country-sampling');
    });
  });
});
