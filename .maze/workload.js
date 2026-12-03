import http from 'k6/http';
import exec from 'k6/execution';
import { check, fail } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const baseUrl = (__ENV.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const mode = __ENV.MODE || 'coverage';
const focus = __ENV.FOCUS || 'mixed';
const vus = Number(__ENV.VUS || (mode === 'coverage' ? 4 : focus === 'read-heavy' ? 12 : 8));
const coverageIterations = Number(__ENV.ITERATIONS || 80);
const rate = Number(__ENV.RATE || (focus === 'read-heavy' ? 4 : 2));
const durationSeconds = Number(__ENV.DURATION_SECONDS || (mode === 'warm' ? 45 : 120));
const summaryPath = __ENV.SUMMARY_PATH || '';

const journeyLatency = new Trend('journey_latency', true);
const successfulJourneys = new Counter('successful_journeys');
const entryRequests = new Counter('entry_requests');
const edgeProbesExecuted = new Counter('edge_probes_executed');

const ENDPOINTS = [
  { key: 'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}', metric: 'ep_gateway_owner_details' },
  { key: 'spring-petclinic-api-gateway POST /fallback', metric: 'ep_gateway_fallback' },
  { key: 'spring-petclinic-customers-service GET /owners', metric: 'ep_customers_owners_list' },
  { key: 'spring-petclinic-customers-service POST /owners', metric: 'ep_customers_owners_create' },
  { key: 'spring-petclinic-customers-service GET /owners/{ownerId}', metric: 'ep_customers_owner_get' },
  { key: 'spring-petclinic-customers-service PUT /owners/{ownerId}', metric: 'ep_customers_owner_update' },
  { key: 'spring-petclinic-customers-service GET /petTypes', metric: 'ep_customers_pet_types' },
  { key: 'spring-petclinic-customers-service POST /owners/{ownerId}/pets', metric: 'ep_customers_pet_create' },
  { key: 'spring-petclinic-customers-service GET /owners/*/pets/{petId}', metric: 'ep_customers_pet_get' },
  { key: 'spring-petclinic-customers-service PUT /owners/*/pets/{petId}', metric: 'ep_customers_pet_update' },
  { key: 'spring-petclinic-vets-service GET /vets', metric: 'ep_vets_list' },
  { key: 'spring-petclinic-visits-service POST /owners/*/pets/{petId}/visits', metric: 'ep_visits_create' },
  { key: 'spring-petclinic-visits-service GET /owners/*/pets/{petId}/visits', metric: 'ep_visits_list_by_pet' },
  { key: 'spring-petclinic-visits-service GET /pets/visits', metric: 'ep_visits_batch_get' },
];

const endpointCounters = Object.fromEntries(
  ENDPOINTS.map(ep => [ep.key, new Counter(ep.metric)]),
);
const indexCounter = new Counter('ep_gateway_index');

function buildScenarios() {
  if (mode === 'smoke') {
    return {
      workload: { executor: 'shared-iterations', vus: 1, iterations: 1, exec: 'runWorkload' },
    };
  }
  if (mode === 'coverage') {
    return {
      workload: {
        executor: 'shared-iterations',
        vus,
        iterations: coverageIterations,
        exec: 'runWorkload',
      },
      edgeProbes: {
        executor: 'shared-iterations',
        vus: 1,
        iterations: 1,
        exec: 'runEdgeProbes',
        startTime: '0s',
      },
    };
  }
  if (mode === 'warm' || mode === 'load') {
    const durationMs = Math.max(500, durationSeconds * 1000 - 50);
    return {
      workload: {
        executor: 'constant-arrival-rate',
        rate,
        timeUnit: '1s',
        duration: `${durationMs}ms`,
        preAllocatedVUs: vus,
        maxVUs: Math.max(vus * 3, 24),
        gracefulStop: '15s',
        exec: 'runWorkload',
      },
    };
  }
  fail(`Unsupported MODE=${mode}; expected smoke, coverage, warm, or load`);
}

const measured = mode === 'warm' || mode === 'load';
const expectedCount = mode === 'smoke' ? 1
  : mode === 'coverage' ? coverageIterations
    : rate * durationSeconds;

const thresholds = {
  http_req_failed: ['rate==0'],
  successful_journeys: [`count==${expectedCount}`],
};
if (measured) {
  thresholds.dropped_iterations = ['count==0'];
}
if (mode === 'coverage') {
  thresholds.edge_probes_executed = ['count==1'];
}

export const options = {
  scenarios: buildScenarios(),
  thresholds,
  summaryTrendStats: ['count', 'min', 'med', 'p(95)', 'max'],
  discardResponseBodies: false,
};

function requireThat(condition, reason) {
  if (!condition) fail(reason);
}

function send(method, gatewayPath, payload, endpointKey, expectedStatuses = [200]) {
  const headers = payload === undefined ? {} : { 'Content-Type': 'application/json' };
  const body = payload === undefined ? null : JSON.stringify(payload);
  const res = http.request(method, baseUrl + gatewayPath, body, {
    headers,
    redirects: 0,
    timeout: '15s',
    responseCallback: http.expectedStatuses(...expectedStatuses),
    tags: { name: endpointKey || `${method} ${gatewayPath}` },
  });
  requireThat(
    expectedStatuses.includes(res.status),
    `${method} ${gatewayPath} returned HTTP ${res.status} (expected ${expectedStatuses.join(',')}) body=${(res.body || '').slice(0, 200)}`,
  );
  if (endpointKey && endpointCounters[endpointKey]) {
    endpointCounters[endpointKey].add(1);
    entryRequests.add(1, { endpoint: endpointKey });
  }
  return res;
}

function uniqueSuffix() {
  return `${exec.vu.idInTest}-${exec.scenario.iterationInTest}`;
}

function phoneForIteration() {
  const n = (exec.vu.idInTest * 100000 + exec.scenario.iterationInTest) % 10000000;
  return `608${String(n).padStart(7, '0')}`;
}

function mixedJourney() {
  const start = Date.now();
  const suffix = uniqueSuffix();
  const phone = phoneForIteration();
  const typeId = (exec.scenario.iterationInTest % 6) + 1;

  // Owners 6 and 1 exercise different pet and visit counts.
  const gwOwner6 = send(
    'GET',
    '/api/gateway/owners/6',
    undefined,
    'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}',
  ).json();
  requireThat(
    gwOwner6 && gwOwner6.id === 6 && Array.isArray(gwOwner6.pets) && gwOwner6.pets.length >= 2,
    'Gateway owner 6 missing seeded pets',
  );

  const gwOwner1 = send(
    'GET',
    '/api/gateway/owners/1',
    undefined,
    'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}',
  ).json();
  requireThat(gwOwner1 && gwOwner1.id === 1, 'Gateway owner 1 lookup failed');

  const fb = send(
    'POST',
    '/fallback',
    '',
    'spring-petclinic-api-gateway POST /fallback',
    [503],
  );
  requireThat((fb.body || '').includes('unavailable'), 'Unexpected /fallback body');

  const allOwners = send(
    'GET',
    '/api/customer/owners',
    undefined,
    'spring-petclinic-customers-service GET /owners',
  ).json();
  requireThat(Array.isArray(allOwners) && allOwners.length >= 10, 'Expected >= 10 owners');

  const createdOwner = send(
    'POST',
    '/api/customer/owners',
    {
      firstName: `Perf${exec.vu.idInTest}`,
      lastName: `User${suffix}`,
      address: '100 Benchmark Way',
      city: 'Madison',
      telephone: phone,
    },
    'spring-petclinic-customers-service POST /owners',
    [201],
  ).json();
  requireThat(createdOwner && Number.isInteger(createdOwner.id) && createdOwner.id > 0, 'POST /owners missing id');
  const ownerId = createdOwner.id;

  const fetchedOwner = send(
    'GET',
    `/api/customer/owners/${ownerId}`,
    undefined,
    'spring-petclinic-customers-service GET /owners/{ownerId}',
  ).json();
  requireThat(fetchedOwner && fetchedOwner.id === ownerId, 'GET /owners/{ownerId} mismatch');

  send(
    'PUT',
    `/api/customer/owners/${ownerId}`,
    {
      firstName: `Perf${exec.vu.idInTest}`,
      lastName: `Updated${suffix}`,
      address: '200 Benchmark Blvd',
      city: 'Monona',
      telephone: phone,
    },
    'spring-petclinic-customers-service PUT /owners/{ownerId}',
    [204],
  );

  const petTypes = send(
    'GET',
    '/api/customer/petTypes',
    undefined,
    'spring-petclinic-customers-service GET /petTypes',
  ).json();
  requireThat(Array.isArray(petTypes) && petTypes.length >= 6, 'Expected >= 6 petTypes');

  const createdPet = send(
    'POST',
    `/api/customer/owners/${ownerId}/pets`,
    {
      id: 0,
      name: `Pet${exec.scenario.iterationInTest}`,
      birthDate: '2021-04-15',
      typeId,
    },
    'spring-petclinic-customers-service POST /owners/{ownerId}/pets',
    [201],
  ).json();
  requireThat(createdPet && Number.isInteger(createdPet.id) && createdPet.id > 0, 'POST /owners/{ownerId}/pets missing id');
  const petId = createdPet.id;

  const fetchedPet = send(
    'GET',
    `/api/customer/owners/${ownerId}/pets/${petId}`,
    undefined,
    'spring-petclinic-customers-service GET /owners/*/pets/{petId}',
  ).json();
  requireThat(fetchedPet && fetchedPet.id === petId, 'GET /owners/*/pets/{petId} mismatch');

  // Pet updates take the pet ID from the request body.
  send(
    'PUT',
    `/api/customer/owners/${ownerId}/pets/${petId}`,
    {
      id: petId,
      name: `PetUpd${exec.scenario.iterationInTest}`,
      birthDate: '2021-06-01',
      typeId,
    },
    'spring-petclinic-customers-service PUT /owners/*/pets/{petId}',
    [204],
  );

  for (let i = 0; i < 2; i++) {
    const vets = send(
      'GET',
      '/api/vet/vets',
      undefined,
      'spring-petclinic-vets-service GET /vets',
    ).json();
    requireThat(Array.isArray(vets) && vets.length >= 6, 'Expected >= 6 vets');
  }

  const createdVisit = send(
    'POST',
    `/api/visit/owners/${ownerId}/pets/${petId}/visits`,
    {
      date: '2026-02-01',
      description: `Checkup ${suffix}`,
    },
    'spring-petclinic-visits-service POST /owners/*/pets/{petId}/visits',
    [201],
  ).json();
  requireThat(createdVisit && Number.isInteger(createdVisit.id), 'POST visits missing id');

  const petVisits = send(
    'GET',
    `/api/visit/owners/${ownerId}/pets/${petId}/visits`,
    undefined,
    'spring-petclinic-visits-service GET /owners/*/pets/{petId}/visits',
  ).json();
  requireThat(Array.isArray(petVisits) && petVisits.length >= 1, 'Expected persisted visit');

  const batchVisits = send(
    'GET',
    '/api/visit/pets/visits?petId=7,8',
    undefined,
    'spring-petclinic-visits-service GET /pets/visits',
  ).json();
  requireThat(batchVisits && Array.isArray(batchVisits.items) && batchVisits.items.length >= 4, 'Expected seeded visits for pets 7,8');

  journeyLatency.add(Date.now() - start);
  successfulJourneys.add(1);
}

function readHeavyJourney() {
  const start = Date.now();

  send('GET', '/api/gateway/owners/6', undefined, 'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}');
  send('GET', '/api/gateway/owners/6', undefined, 'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}');
  send('GET', '/api/gateway/owners/1', undefined, 'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}');

  send('GET', '/api/customer/owners', undefined, 'spring-petclinic-customers-service GET /owners');
  send('GET', '/api/customer/owners/1', undefined, 'spring-petclinic-customers-service GET /owners/{ownerId}');
  send('GET', '/api/customer/owners/3', undefined, 'spring-petclinic-customers-service GET /owners/{ownerId}');
  send('GET', '/api/customer/petTypes', undefined, 'spring-petclinic-customers-service GET /petTypes');
  send('GET', '/api/customer/petTypes', undefined, 'spring-petclinic-customers-service GET /petTypes');
  send('GET', '/api/customer/owners/6/pets/7', undefined, 'spring-petclinic-customers-service GET /owners/*/pets/{petId}');
  send('GET', '/api/customer/owners/6/pets/8', undefined, 'spring-petclinic-customers-service GET /owners/*/pets/{petId}');

  for (let i = 0; i < 3; i++) {
    send('GET', '/api/vet/vets', undefined, 'spring-petclinic-vets-service GET /vets');
  }

  send('GET', '/api/visit/owners/6/pets/7/visits', undefined, 'spring-petclinic-visits-service GET /owners/*/pets/{petId}/visits');
  send('GET', '/api/visit/owners/6/pets/8/visits', undefined, 'spring-petclinic-visits-service GET /owners/*/pets/{petId}/visits');
  send('GET', '/api/visit/pets/visits?petId=7,8', undefined, 'spring-petclinic-visits-service GET /pets/visits');
  send('GET', '/api/visit/pets/visits?petId=7,8', undefined, 'spring-petclinic-visits-service GET /pets/visits');

  journeyLatency.add(Date.now() - start);
  successfulJourneys.add(1);
}

function writeHeavyJourney() {
  const start = Date.now();
  const suffix = uniqueSuffix();
  const phone = phoneForIteration();

  for (let step = 0; step < 2; step++) {
    const owner = send(
      'POST',
      '/api/customer/owners',
      {
        firstName: `Write${step}`,
        lastName: `Batch${suffix}`,
        address: '400 Load St',
        city: 'Madison',
        telephone: phone,
      },
      'spring-petclinic-customers-service POST /owners',
      [201],
    ).json();
    const ownerId = owner.id;
    send(
      'PUT',
      `/api/customer/owners/${ownerId}`,
      {
        firstName: `Write${step}`,
        lastName: `Updated${suffix}`,
        address: '401 Load St',
        city: 'Sun Prairie',
        telephone: phone,
      },
      'spring-petclinic-customers-service PUT /owners/{ownerId}',
      [204],
    );
    const pet = send(
      'POST',
      `/api/customer/owners/${ownerId}/pets`,
      {
        id: 0,
        name: `WPet${step}`,
        birthDate: '2022-03-10',
        typeId: ((exec.scenario.iterationInTest + step) % 6) + 1,
      },
      'spring-petclinic-customers-service POST /owners/{ownerId}/pets',
      [201],
    ).json();
    const petId = pet.id;
    send(
      'PUT',
      `/api/customer/owners/${ownerId}/pets/${petId}`,
      {
        id: petId,
        name: `WPetUpd${step}`,
        birthDate: '2022-04-10',
        typeId: 2,
      },
      'spring-petclinic-customers-service PUT /owners/*/pets/{petId}',
      [204],
    );
    send(
      'POST',
      `/api/visit/owners/${ownerId}/pets/${petId}/visits`,
      {
        date: '2026-03-01',
        description: `Write visit A ${suffix}-${step}`,
      },
      'spring-petclinic-visits-service POST /owners/*/pets/{petId}/visits',
      [201],
    );
    if (step === 0) {
      send(
        'POST',
        `/api/visit/owners/${ownerId}/pets/${petId}/visits`,
        {
          date: '2026-03-02',
          description: `Write visit B ${suffix}`,
        },
        'spring-petclinic-visits-service POST /owners/*/pets/{petId}/visits',
        [201],
      );
      send('GET', `/api/gateway/owners/${ownerId}`, undefined, 'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}');
    }
  }
  send('GET', '/api/vet/vets', undefined, 'spring-petclinic-vets-service GET /vets');

  journeyLatency.add(Date.now() - start);
  successfulJourneys.add(1);
}

export function runWorkload() {
  if (focus === 'mixed') {
    mixedJourney();
  } else if (focus === 'read-heavy') {
    readHeavyJourney();
  } else if (focus === 'write-heavy') {
    writeHeavyJourney();
  } else {
    fail(`Unsupported FOCUS=${focus}; expected mixed, read-heavy, or write-heavy`);
  }
}

export function runEdgeProbes() {
  const indexRes = http.get(`${baseUrl}/`, {
    tags: { name: 'GET /' },
    responseCallback: http.expectedStatuses(200),
  });
  check(indexRes, {
    'GET / returns 200 HTML': r => r.status === 200 && (r.body || '').includes('<html'),
  }) || fail(`GET / returned HTTP ${indexRes.status}`);
  indexCounter.add(1);

  send(
    'PUT',
    '/api/customer/owners/999999',
    {
      firstName: 'Missing',
      lastName: 'Owner',
      address: 'Nowhere',
      city: 'None',
      telephone: '6085550000',
    },
    'spring-petclinic-customers-service PUT /owners/{ownerId}',
    [404],
  );
  send(
    'POST',
    '/api/customer/owners/999999/pets',
    { id: 0, name: 'Ghost', birthDate: '2020-01-01', typeId: 1 },
    'spring-petclinic-customers-service POST /owners/{ownerId}/pets',
    [404],
  );
  send(
    'GET',
    '/api/customer/owners/1/pets/999999',
    undefined,
    'spring-petclinic-customers-service GET /owners/*/pets/{petId}',
    [404],
  );

  // 3. Create an owner with zero pets and query GET /api/gateway/owners/{id}:
  // The empty pet list can exercise the visits client fallback.
  const emptyOwner = send(
    'POST',
    '/api/customer/owners',
    {
      firstName: 'Zero',
      lastName: 'Pets',
      address: '1 Empty Ln',
      city: 'Madison',
      telephone: '6085550001',
    },
    'spring-petclinic-customers-service POST /owners',
    [201],
  ).json();
  const emptyGw = send(
    'GET',
    `/api/gateway/owners/${emptyOwner.id}`,
    undefined,
    'spring-petclinic-api-gateway GET /api/gateway/owners/{ownerId}',
    [200],
  ).json();
  requireThat(emptyGw && emptyGw.id === emptyOwner.id, 'Zero-pet owner gateway lookup failed');

  edgeProbesExecuted.add(1);
}

export default function () {
  runWorkload();
}

export function handleSummary(data) {
  const endpointCounts = {};
  for (const ep of ENDPOINTS) {
    const metric = data.metrics[ep.metric];
    endpointCounts[ep.key] = metric && metric.values ? (metric.values.count || 0) : 0;
  }
  const indexMetric = data.metrics.ep_gateway_index;
  const payload = {
    mode,
    focus,
    base_url: baseUrl,
    requests: endpointCounts,
    extra_routes: {
      'spring-petclinic-api-gateway GET /': indexMetric && indexMetric.values ? (indexMetric.values.count || 0) : 0,
    },
    databases: {
      'petclinic-db': [
        'spring-petclinic-customers-service',
        'spring-petclinic-vets-service',
        'spring-petclinic-visits-service',
      ],
    },
    http_reqs: data.metrics.http_reqs?.values?.count ?? 0,
    http_req_failed_rate: data.metrics.http_req_failed?.values?.rate ?? 0,
    successful_journeys: data.metrics.successful_journeys?.values?.count ?? 0,
    edge_probes_executed: data.metrics.edge_probes_executed?.values?.count ?? 0,
    latency_ms: data.metrics.journey_latency?.values ?? {},
  };
  const out = { stdout: JSON.stringify(payload, null, 2) + '\n' };
  if (summaryPath) {
    out[summaryPath] = JSON.stringify(payload, null, 2) + '\n';
  }
  return out;
}
