const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { after, before, beforeEach, test } = require('node:test');

const { MongoDBContainer } = require('@testcontainers/mongodb');
const express = require('express');
const mongoose = require('mongoose');
const supertest = require('supertest');

const DeliveryNoteOutbox = require('../models/DeliveryNoteOutbox');
const DeliveryNoteSyncState = require('../models/DeliveryNoteSyncState');
const Item = require('../models/Item');
const TransportAcceptance = require('../models/TransportAcceptance');
const TransportRequest = require('../models/TransportRequest');
const User = require('../models/User');
const itemsRouter = require('../routes/items');
const { createDeliveryNoteOutboxRepository } = require('../services/deliveryNoteOutboxRepository');
const {
  createDeliveryNoteReconciliationService,
} = require('../services/deliveryNoteReconciliationService');
const { createDeliveryNoteSyncService } = require('../services/deliveryNoteSyncService');
const { createItemBulkMutationService } = require('../services/itemBulkMutationService');
const { createItemMutationService } = require('../services/itemMutationService');
const { buildDeliveryNoteEvent } = require('../utils/deliveryNoteEvent');
const { clearNonceCache, createServiceAuthHeaders } = require('../utils/serviceAuth');

let mongoContainer;
let itemMutations;
let api;
let serviceClients;
let originalServiceAuthClients;

function rawJsonBody(req, _res, buffer) {
  req.rawBody = buffer;
}

function configureServiceActors() {
  const adminId = new mongoose.Types.ObjectId();
  const botId = new mongoose.Types.ObjectId();
  serviceClients = {
    admin: {
      clientId: 'milestone9-admin-test',
      secret: randomUUID(),
      actorUserId: adminId.toString(),
      allowed: [{ method: '*', pathPrefix: '/api/items' }],
    },
    bot: {
      clientId: 'milestone9-bot-test',
      secret: randomUUID(),
      actorUserId: botId.toString(),
      allowed: [{ method: '*', pathPrefix: '/api/items' }],
    },
  };
  process.env.SERVICE_AUTH_CLIENTS_JSON = JSON.stringify(Object.values(serviceClients));

  return {
    admin: {
      _id: adminId,
      email: 'marko.krajina@osijek-koteks.hr',
      password: 'unused-test-password',
      firstName: 'Admin',
      lastName: 'Test',
      company: 'Osijek-Koteks',
      role: 'admin',
      codes: [],
      assignedRegistrations: [],
      hasFullAccess: false,
    },
    bot: {
      _id: botId,
      email: 'quarry-bot@integration.test',
      password: 'unused-test-password',
      firstName: 'Quarry',
      lastName: 'Bot',
      company: 'Test Quarry',
      role: 'bot',
      quarryCode: '23453',
      codes: [],
      assignedRegistrations: [],
      hasFullAccess: false,
    },
  };
}

function signedApiRequest({ actor, method, path, body }) {
  const client = serviceClients[actor];
  const bodyString = body === undefined ? '' : JSON.stringify(body);
  const headers = createServiceAuthHeaders({
    method,
    pathWithQuery: path,
    bodyString,
    clientId: client.clientId,
    secret: client.secret,
  });
  let request = api[method.toLowerCase()](path);

  for (const [name, value] of Object.entries(headers)) {
    request = request.set(name, value);
  }
  if (body !== undefined) {
    request = request.type('application/json').send(bodyString);
  }

  return request;
}

function apiItem(overrides = {}) {
  return {
    title: `RN-API-${new mongoose.Types.ObjectId()}`,
    code: 'BELI_MANASTIR',
    registracija: 'OS-123-AB',
    neto: 24500,
    tezina: 24500,
    prijevoznik: 'Slavonija Transport',
    pdfUrl: 'https://source.example/delivery-note.pdf',
    creationDate: '2026-08-24T07:55:00.000Z',
    ...overrides,
  };
}

function itemData(overrides = {}) {
  return {
    title: `RN-${new mongoose.Types.ObjectId()}`,
    code: 'BELI_MANASTIR',
    createdBy: new mongoose.Types.ObjectId(),
    quarryCode: '23453',
    neto: 24500,
    tezina: 24500,
    prijevoznik: 'Slavonija Transport',
    pdfUrl: 'https://source.example/delivery-note.pdf',
    creationDate: new Date('2026-08-24T07:55:00.000Z'),
    registracija: 'OS-123-AB',
    approvalStatus: 'na čekanju',
    in_transit: false,
    ...overrides,
  };
}

function syncService(overrides = {}) {
  return createDeliveryNoteSyncService({
    SyncStateModel: DeliveryNoteSyncState,
    OutboxModel: DeliveryNoteOutbox,
    targetNames: ['PRODUCTION', 'STAGING'],
    ...overrides,
  });
}

async function createItem(overrides = {}) {
  return itemMutations.withTransaction(({ saveItem }) => saveItem(new Item(itemData(overrides))));
}

before(async () => {
  originalServiceAuthClients = process.env.SERVICE_AUTH_CLIENTS_JSON;
  mongoContainer = await new MongoDBContainer('mongo:8.0.15').start();
  await mongoose.connect(mongoContainer.getConnectionString(), {
    dbName: 'milestone9',
    directConnection: true,
  });
  await Promise.all([
    Item.init(),
    DeliveryNoteSyncState.init(),
    DeliveryNoteOutbox.init(),
    TransportAcceptance.init(),
    TransportRequest.init(),
    User.init(),
  ]);
  itemMutations = createItemMutationService({
    connection: mongoose.connection,
    syncService: syncService(),
  });

  const app = express();
  app.use(express.json({ verify: rawJsonBody }));
  app.set('io', { emit() {} });
  app.use('/api/items', itemsRouter);
  api = supertest(app);
});

after(async () => {
  if (originalServiceAuthClients === undefined) {
    delete process.env.SERVICE_AUTH_CLIENTS_JSON;
  } else {
    process.env.SERVICE_AUTH_CLIENTS_JSON = originalServiceAuthClients;
  }
  await mongoose.disconnect();
  if (mongoContainer) await mongoContainer.stop();
});

beforeEach(async () => {
  clearNonceCache();
  await Promise.all([
    Item.deleteMany({}),
    DeliveryNoteSyncState.deleteMany({}),
    DeliveryNoteOutbox.deleteMany({}),
    TransportAcceptance.deleteMany({}),
    TransportRequest.deleteMany({}),
    User.deleteMany({}),
  ]);
  const actors = configureServiceActors();
  await User.collection.insertMany([actors.admin, actors.bot]);
});

test('commits Item, latest state, and target deliveries together', async () => {
  const item = await createItem();
  const state = await DeliveryNoteSyncState.findOne({ sourceId: item.id }).lean();
  const outbox = await DeliveryNoteOutbox.findOne({ 'event.sourceId': item.id }).lean();

  assert.ok(state);
  assert.equal(state.eventType, 'UPSERT');
  assert.equal(state.quarryCode, '23453');
  assert.equal(state.destinationCode, 'BELI_MANASTIR');
  assert.ok(outbox);
  assert.deepEqual(
    outbox.deliveries.map(delivery => delivery.target),
    ['PRODUCTION', 'STAGING']
  );
});

test('retroactive carrier unification republishes every corrected Item', async () => {
  const sourceCarrier = 'AP IVIC';
  const canonicalCarrier = 'AP IVIC IVICA';
  const items = [];
  for (let index = 0; index < 4; index += 1) {
    items.push(
      await createItem({
        title: `RN-CARRIER-${index + 1}`,
        prijevoznik: sourceCarrier,
      })
    );
  }

  const originalStates = await DeliveryNoteSyncState.find({
    sourceId: { $in: items.map(item => item.id) },
  }).lean();
  assert.equal(originalStates.length, 4);
  assert.ok(originalStates.every(state => state.carrierName === sourceCarrier));

  const bulkMutations = createItemBulkMutationService({
    ItemModel: Item,
    itemMutationService: itemMutations,
    batchSize: 2,
  });
  const updatedCount = await bulkMutations.updateMatchingItems({
    filter: { prijevoznik: sourceCarrier },
    mutateItem(item) {
      item.prijevoznik = canonicalCarrier;
    },
  });

  assert.equal(updatedCount, 4);

  const [storedItems, correctedStates, correctedOutboxEvents] = await Promise.all([
    Item.find({ _id: { $in: items.map(item => item._id) } }).lean(),
    DeliveryNoteSyncState.find({ sourceId: { $in: items.map(item => item.id) } }).lean(),
    DeliveryNoteOutbox.find({
      'event.sourceId': { $in: items.map(item => item.id) },
      'event.carrierName': canonicalCarrier,
    }).lean(),
  ]);

  assert.equal(storedItems.length, 4);
  assert.ok(storedItems.every(item => item.prijevoznik === canonicalCarrier));
  assert.equal(correctedStates.length, 4);
  assert.ok(correctedStates.every(state => state.carrierName === canonicalCarrier));
  assert.equal(correctedOutboxEvents.length, 4);
  correctedOutboxEvents.forEach(event => {
    assert.deepEqual(
      event.deliveries.map(delivery => delivery.target),
      ['PRODUCTION', 'STAGING']
    );
  });

  const originalStateBySourceId = new Map(originalStates.map(state => [state.sourceId, state]));
  correctedStates.forEach(state => {
    const original = originalStateBySourceId.get(state.sourceId);
    assert.notEqual(state.eventId, original.eventId);
    assert.ok(state.sourceUpdatedAt > original.sourceUpdatedAt);
  });

  const reconciliation = createDeliveryNoteReconciliationService({
    SyncStateModel: DeliveryNoteSyncState,
  });
  const page = await reconciliation.list({ limit: '10' });
  assert.equal(page.records.length, 4);
  assert.ok(page.records.every(record => record.carrierName === canonicalCarrier));
});

test('carrier migration matches raw whitespace variants and leaves canonical rows untouched', async () => {
  const canonicalItem = await createItem({ prijevoznik: 'ACME' });
  const legacyItems = [
    itemData({ _id: new mongoose.Types.ObjectId(), prijevoznik: 'ACME ' }),
    itemData({ _id: new mongoose.Types.ObjectId(), prijevoznik: ' ACME' }),
  ];
  // Native insertion retains the legacy whitespace that Mongoose would trim on writes.
  await Item.collection.insertMany(legacyItems);
  const uri = new URL(mongoContainer.getConnectionString());
  uri.pathname = '/milestone9';
  uri.searchParams.set('directConnection', 'true');
  uri.searchParams.set('serverSelectionTimeoutMS', '5000');
  const runMigration = () =>
    promisify(execFile)(
      process.execPath,
      [path.join(__dirname, '../scripts/migrate-normalize-carriers.js'), '--apply'],
      {
        env: { ...process.env, MONGODB_URI: uri.toString() },
        timeout: 20000,
      }
    );

  const { stdout } = await runMigration();
  assert.match(stdout, /Done\. Updated 2 document\(s\)/);
  const storedCanonical = await Item.findById(canonicalItem._id).lean();
  assert.equal(storedCanonical.updatedAt.getTime(), canonicalItem.updatedAt.getTime());
  for (const legacy of legacyItems) {
    assert.equal((await Item.findById(legacy._id)).prijevoznik, 'ACME');
    const state = await DeliveryNoteSyncState.findOne({ sourceId: legacy._id.toString() });
    assert.equal(state.carrierName, 'ACME');
  }
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 3);
  assert.match((await runMigration()).stdout, /Nothing to consolidate/);
});

test('enqueues only meaningful updates and retains a DELETE tombstone', async () => {
  const createdItem = await createItem();
  const originalState = await DeliveryNoteSyncState.findOne({ sourceId: createdItem.id }).lean();

  await itemMutations.withTransaction(async ({ session, saveItem }) => {
    const item = await Item.findById(createdItem._id).session(session);
    item.isPaid = true;
    item.paidAt = new Date();
    await saveItem(item);
  });
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 1);
  assert.equal(
    (await DeliveryNoteSyncState.findOne({ sourceId: createdItem.id })).sourceUpdatedAt.getTime(),
    originalState.sourceUpdatedAt.getTime()
  );

  await itemMutations.withTransaction(async ({ session, saveItem }) => {
    const item = await Item.findById(createdItem._id).session(session);
    item.code = 'OSIJEK';
    await saveItem(item);
  });
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 2);
  assert.equal(
    (await DeliveryNoteSyncState.findOne({ sourceId: createdItem.id })).destinationCode,
    'OSIJEK'
  );

  await itemMutations.withTransaction(async ({ session, deleteItem }) => {
    const item = await Item.findById(createdItem._id).session(session);
    await deleteItem(item);
  });

  assert.equal(await Item.countDocuments(), 0);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 3);
  const tombstone = await DeliveryNoteSyncState.findOne({ sourceId: createdItem.id }).lean();
  assert.equal(tombstone.eventType, 'DELETE');
  assert.equal(tombstone.destinationCode, 'OSIJEK');
  assert.equal(tombstone.quarryCode, '23453');
});

test('rolls back the Item and SyncState when outbox creation fails', async () => {
  const failingSync = syncService({
    OutboxModel: {
      async create() {
        throw new Error('simulated outbox failure');
      },
    },
  });
  const failingMutations = createItemMutationService({
    connection: mongoose.connection,
    syncService: failingSync,
  });
  const sourceId = new mongoose.Types.ObjectId();

  await assert.rejects(
    () =>
      failingMutations.withTransaction(({ saveItem }) =>
        saveItem(new Item({ ...itemData(), _id: sourceId }))
      ),
    /simulated outbox failure/
  );

  assert.equal(await Item.countDocuments({ _id: sourceId }), 0);
  assert.equal(await DeliveryNoteSyncState.countDocuments({ sourceId: sourceId.toString() }), 0);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 0);
});

test('replacement commits the old DELETE and new UPSERT in one transaction', async () => {
  const oldItem = await createItem({ title: 'RN-REPLACEMENT' });
  let replacement;

  await itemMutations.withTransaction(async ({ session, saveItem, deleteItem }) => {
    const existing = await Item.findById(oldItem._id).session(session);
    await deleteItem(existing);
    replacement = await saveItem(new Item(itemData({ title: 'RN-REPLACEMENT' })));
  });

  assert.equal(await Item.countDocuments(), 1);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 3);
  assert.equal((await DeliveryNoteSyncState.findOne({ sourceId: oldItem.id })).eventType, 'DELETE');
  assert.equal(
    (await DeliveryNoteSyncState.findOne({ sourceId: replacement.id })).eventType,
    'UPSERT'
  );
});

test('outbox leases and target results remain independent in MongoDB', async () => {
  const item = await createItem();
  const repository = createDeliveryNoteOutboxRepository({ OutboxModel: DeliveryNoteOutbox });
  const dueAt = new Date('2026-08-26T10:00:00.000Z');

  await DeliveryNoteOutbox.updateOne(
    { 'event.sourceId': item.id },
    { $set: { 'deliveries.$[].nextAttemptAt': dueAt } }
  );
  const production = await repository.claimNext({
    target: 'PRODUCTION',
    now: dueAt,
    leaseUntil: new Date('2026-08-26T10:00:30.000Z'),
    leaseToken: 'production-lease',
  });
  const staging = await repository.claimNext({
    target: 'STAGING',
    now: dueAt,
    leaseUntil: new Date('2026-08-26T10:00:30.000Z'),
    leaseToken: 'staging-lease',
  });

  assert.ok(production);
  assert.ok(staging);
  assert.equal(production.outboxId.toString(), staging.outboxId.toString());

  await repository.markDelivered({
    ...production,
    deliveredAt: new Date('2026-08-26T10:00:01.000Z'),
  });
  await repository.markFailed({
    ...staging,
    lastError: 'HTTP 503',
    nextAttemptAt: new Date('2026-08-26T10:00:05.000Z'),
  });

  const stored = await DeliveryNoteOutbox.findById(production.outboxId).lean();
  const productionState = stored.deliveries.find(delivery => delivery.target === 'PRODUCTION');
  const stagingState = stored.deliveries.find(delivery => delivery.target === 'STAGING');
  assert.equal(productionState.deliveredAt.toISOString(), '2026-08-26T10:00:01.000Z');
  assert.equal(productionState.attemptCount, 0);
  assert.equal(stagingState.deliveredAt, null);
  assert.equal(stagingState.attemptCount, 1);
  assert.equal(stagingState.lastError, 'HTTP 503');
  assert.equal(stagingState.nextAttemptAt.toISOString(), '2026-08-26T10:00:05.000Z');
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 1);
});

test('reconciliation paginates real UPSERT and DELETE states by timestamp and source ID', async () => {
  const baseItem = new Item(itemData());
  baseItem._id = new mongoose.Types.ObjectId();
  baseItem.createdAt = new Date('2026-08-20T00:00:00.000Z');
  baseItem.updatedAt = new Date('2026-08-24T08:00:00.000Z');
  const first = buildDeliveryNoteEvent({ item: baseItem });
  const second = {
    ...first,
    eventId: '00000000-0000-4000-8000-000000000002',
    sourceId: `${first.sourceId}b`,
    eventType: 'DELETE',
  };
  const third = {
    ...first,
    eventId: '00000000-0000-4000-8000-000000000003',
    sourceId: `${first.sourceId}c`,
    sourceUpdatedAt: new Date('2026-08-24T09:00:00.000Z'),
  };
  await DeliveryNoteSyncState.insertMany([first, second, third]);
  const reconciliation = createDeliveryNoteReconciliationService({
    SyncStateModel: DeliveryNoteSyncState,
  });

  const firstPage = await reconciliation.list({ limit: '2' });
  const secondPage = await reconciliation.list({ limit: '2', cursor: firstPage.nextCursor });

  assert.deepEqual(
    firstPage.records.map(record => record.eventType),
    ['UPSERT', 'DELETE']
  );
  assert.deepEqual(
    secondPage.records.map(record => record.sourceId),
    [third.sourceId]
  );
  assert.equal(secondPage.nextCursor, null);
});

test('actual HMAC Item routes publish every meaningful update and the DELETE tombstone', async () => {
  const createResponse = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body: apiItem(),
  });
  assert.equal(createResponse.status, 201, createResponse.text);
  const itemId = createResponse.body._id;
  assert.equal(createResponse.body.quarryCode, '23453');
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 1);

  const payResponse = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${itemId}/pay`,
    body: { isPaid: true },
  });
  assert.equal(payResponse.status, 200, payResponse.text);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 1);

  const titleResponse = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${itemId}`,
    body: { title: 'RN-API-RENAMED' },
  });
  assert.equal(titleResponse.status, 200, titleResponse.text);
  // The title is the note number the portal shows.
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 2);

  const relevantUpdateResponse = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${itemId}`,
    body: { code: 'OSIJEK', neto: 25000, tezina: 25000 },
  });
  assert.equal(relevantUpdateResponse.status, 200, relevantUpdateResponse.text);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 3);

  const codeResponse = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${itemId}/code`,
    body: { code: 'VINKOVCI' },
  });
  assert.equal(codeResponse.status, 200, codeResponse.text);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 4);

  const approvalResponse = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${itemId}/approval`,
    body: { approvalStatus: 'odobreno', inTransit: true },
  });
  assert.equal(approvalResponse.status, 200, approvalResponse.text);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 5);

  const deleteResponse = await signedApiRequest({
    actor: 'admin',
    method: 'DELETE',
    path: `/api/items/${itemId}`,
  });
  assert.equal(deleteResponse.status, 200, deleteResponse.text);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 6);

  const tombstone = await DeliveryNoteSyncState.findOne({ sourceId: itemId }).lean();
  assert.equal(tombstone.eventType, 'DELETE');
  assert.equal(tombstone.destinationCode, 'VINKOVCI');
  assert.equal(tombstone.quarryCode, '23453');
});

test('approval publishes the current destination after an edit between initial read and save', async t => {
  const item = await createItem();
  const originalExec = Item.Query.prototype.exec;
  let edited = false;
  t.mock.method(Item.Query.prototype, 'exec', async function (...args) {
    const result = await originalExec.apply(this, args);
    if (!edited && this.op === 'findOne' && !this.getOptions().session && result?.id === item.id) {
      edited = true;
      // The approval request retains its initial document while another transaction commits.
      await itemMutations.withTransaction(async ({ session, saveItem }) => {
        const current = await Item.findById(item._id).session(session);
        current.code = 'OSIJEK';
        current.tezina = 26000;
        await saveItem(current);
      });
    }
    return result;
  });

  const response = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${item.id}/approval`,
    body: { approvalStatus: 'odobreno', neto: 27000, inTransit: true },
  });
  assert.equal(response.status, 200, response.text);
  assert.ok(edited);
  assert.equal(response.body.code, 'OSIJEK');
  assert.equal(response.body.tezina, 26000);
  assert.equal(response.body.neto, 27000);
  const stored = await Item.findById(item._id);
  const state = await DeliveryNoteSyncState.findOne({ sourceId: item.id });
  const outbox = await DeliveryNoteOutbox.findOne({ 'event.eventId': state.eventId });
  assert.equal(stored.code, 'OSIJEK');
  assert.equal(stored.approvalStatus, 'odobreno');
  assert.equal(state.destinationCode, 'OSIJEK');
  assert.equal(outbox.event.destinationCode, 'OSIJEK');
});

test('actual replacement route publishes the old DELETE and new UPSERT', async () => {
  const body = apiItem({ title: 'RN-API-REPLACEMENT' });
  const firstResponse = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body,
  });
  assert.equal(firstResponse.status, 201, firstResponse.text);

  const secondResponse = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body,
  });
  assert.equal(secondResponse.status, 201, secondResponse.text);
  assert.notEqual(secondResponse.body._id, firstResponse.body._id);
  assert.equal(await Item.countDocuments(), 1);
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 3);
  assert.equal(
    (await DeliveryNoteSyncState.findOne({ sourceId: firstResponse.body._id })).eventType,
    'DELETE'
  );
  assert.equal(
    (await DeliveryNoteSyncState.findOne({ sourceId: secondResponse.body._id })).eventType,
    'UPSERT'
  );
});

test('old TransportAcceptance link and TransportRequest completion still work', async () => {
  const createResponse = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body: apiItem({ code: 'SITE-1', registracija: 'OS-555-XY' }),
  });
  assert.equal(createResponse.status, 201, createResponse.text);

  const request = await TransportRequest.create({
    kamenolom: 'MOLARIS',
    gradiliste: 'SITE-1',
    brojKamiona: 1,
    prijevozNaDan: '28/08/2026',
    isplataPoT: 5,
    userId: serviceClients.admin.actorUserId,
    userEmail: 'marko.krajina@osijek-koteks.hr',
    assignedTo: 'All',
  });
  const acceptance = await TransportAcceptance.create({
    requestId: request._id,
    userId: serviceClients.bot.actorUserId,
    registrations: [],
    acceptedCount: 1,
    gradiliste: 'SITE-1',
    status: 'approved',
  });

  const approvalResponse = await signedApiRequest({
    actor: 'admin',
    method: 'PATCH',
    path: `/api/items/${createResponse.body._id}/approval`,
    body: { approvalStatus: 'odobreno', inTransit: false },
  });
  assert.equal(approvalResponse.status, 200, approvalResponse.text);

  const [storedItem, storedAcceptance, storedRequest] = await Promise.all([
    Item.findById(createResponse.body._id).lean(),
    TransportAcceptance.findById(acceptance._id).lean(),
    TransportRequest.findById(request._id).lean(),
  ]);
  assert.equal(storedItem.transportAcceptanceId.toString(), acceptance.id);
  assert.deepEqual(storedAcceptance.registrations, ['OS-555-XY']);
  assert.equal(storedRequest.status, 'Završen');
  assert.equal(await DeliveryNoteOutbox.countDocuments(), 2);
});

test('discards a load under one tonne and publishes both its arrival and removal', async () => {
  const outboxBefore = await DeliveryNoteOutbox.countDocuments();
  const body = apiItem({ neto: 500, tezina: 500 });

  const response = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body,
  });

  // The uploader must not be able to tell. It gets the same 201 and the same
  // item body it would for any other load, the _id included.
  assert.equal(response.status, 201, response.text);
  assert.ok(response.body._id, 'the response must still carry the item id');
  assert.equal(response.body.title, body.title);
  assert.equal(response.body.tezina, 500);

  // Nothing is left behind in the collection.
  assert.equal(await Item.countDocuments({ title: body.title }), 0);
  assert.equal(await Item.countDocuments({ _id: response.body._id }), 0);

  // The targets saw it arrive and then go, rather than never hearing of it:
  // one UPSERT from the create, one DELETE from the discard.
  assert.equal(await DeliveryNoteOutbox.countDocuments(), outboxBefore + 2);
});

test('keeps a load of exactly one tonne, and one whose weight is unknown', async () => {
  const atCutoff = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body: apiItem({ neto: 1000, tezina: 1000 }),
  });
  assert.equal(atCutoff.status, 201, atCutoff.text);
  assert.equal(atCutoff.body.tezina, 1000);

  // A missing weight means "unknown", not "light" — it must not be discarded.
  const noWeight = apiItem();
  delete noWeight.neto;
  delete noWeight.tezina;

  const unknown = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body: noWeight,
  });
  assert.equal(unknown.status, 201, unknown.text);
  assert.equal(await Item.countDocuments({ title: noWeight.title }), 1);
});

test('an uploader cannot tell a discarded load from a kept one', async () => {
  const kept = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body: apiItem({ neto: 24500, tezina: 24500 }),
  });

  const discarded = await signedApiRequest({
    actor: 'bot',
    method: 'POST',
    path: '/api/items',
    body: apiItem({ neto: 500, tezina: 500 }),
  });

  // Same status and the same set of fields on the way out — the only
  // difference is that one of the two rows no longer exists.
  assert.equal(discarded.status, kept.status);
  assert.deepEqual(Object.keys(discarded.body).sort(), Object.keys(kept.body).sort());

  assert.equal(await Item.countDocuments({ _id: kept.body._id }), 1);
  assert.equal(await Item.countDocuments({ _id: discarded.body._id }), 0);
});
