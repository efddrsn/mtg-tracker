import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const guest = 'scripts/aws-liga-artifact-guest.py';
const archiveSize = 65_656; // A stored 64 KiB packet.json member and ZIP headers.
const blockId = Buffer.from('liga-report').toString('base64');
const commitBlock = `<?xml version="1.0" encoding="utf-8"?><BlockList><Uncommitted>${blockId}</Uncommitted></BlockList>`;

function storageUrl(value, core) {
  const url = new URL(value);
  assert(url.protocol === 'https:' && url.hostname.endsWith('.blob.core.windows.net'), 'Unexpected GitHub artifact storage host');
  assert(url.searchParams.get('sr') === 'b' && url.searchParams.has('sig'), 'Expected a blob-scoped artifact URL');
  core.setSecret(url.href);
  core.setSecret(url.searchParams.get('sig'));
  core.setSecret(encodeURIComponent(url.searchParams.get('sig')));
  return url;
}

function artifactApi(core) {
  // The v2 SDK uses this same runtime-token scope and JSON Twirp contract.
  // https://github.com/actions/toolkit/tree/main/packages/artifact/src/internal
  const token = process.env.ACTIONS_RUNTIME_TOKEN;
  assert(token, 'GitHub Actions did not provide an artifact runtime token');
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const scope = claims.scp.split(' ').find(value => value.startsWith('Actions.Results:'));
  assert(scope, 'GitHub Actions did not provide an artifact results scope');
  const [, workflow_run_backend_id, workflow_job_run_backend_id] = scope.split(':');
  assert(workflow_run_backend_id && workflow_job_run_backend_id, 'Artifact scope has no backend IDs');
  const endpoint = new URL(process.env.ACTIONS_RESULTS_URL);
  assert(endpoint.protocol === 'https:' && endpoint.hostname.endsWith('.actions.githubusercontent.com'), 'Unexpected GitHub Actions results endpoint');
  core.setSecret(token);

  return async (method, fields) => {
    const url = new URL(`/twirp/github.actions.results.api.v1.ArtifactService/${method}`, endpoint);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ workflow_run_backend_id, workflow_job_run_backend_id, ...fields }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`GitHub artifact ${method} did not respond`);
    }
    assert(response.ok, `GitHub artifact ${method} returned HTTP ${response.status}`);
    return response.json();
  };
}

async function allocate(api, core, name) {
  const result = await api('CreateArtifact', { name, version: 4, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  assert(result.ok, 'GitHub did not allocate the guest artifact');
  const upload = storageUrl(result.signed_upload_url, core);
  assert(upload.searchParams.get('sp')?.includes('w'), 'GitHub artifact URL cannot stage a block');
  return { name, upload };
}

function python(args, config) {
  const result = spawnSync('python3', [guest, ...args], {
    input: JSON.stringify(config), encoding: 'utf8', timeout: 50_000,
  });
  assert.equal(result.status, 0, result.stderr?.trim() || 'Guest artifact helper failed');
  return result.stdout;
}

async function receive(api, core, directory, config, slot, artifact) {
  const commitUrl = new URL(artifact.upload);
  commitUrl.searchParams.set('comp', 'blocklist');
  let response;
  try {
    response = await fetch(commitUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/xml',
        'if-none-match': '*',
        'x-ms-blob-content-type': 'application/zip',
        'x-ms-version': '2021-12-02',
      },
      body: commitBlock,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return null;
  }
  const storageError = response.headers.get('x-ms-error-code');
  await response.body?.cancel();
  if ([404, 408, 429, 500, 502, 503, 504].includes(response.status) ||
      (response.status === 400 && storageError === 'InvalidBlockList')) return null;
  // A successful commit with a lost response can be retried without replacing the blob.
  assert(response.status === 201 || response.status === 412, `Guest artifact block commit returned HTTP ${response.status} (${storageError ?? 'no storage code'})`);

  const finalized = await api('FinalizeArtifact', { name: artifact.name, size: String(archiveSize) });
  assert(finalized.ok, 'GitHub did not finalize the guest artifact');
  const signed = await api('GetSignedArtifactURL', { name: artifact.name });
  const archiveResponse = await fetch(storageUrl(signed.signed_url, core), {
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  assert.equal(archiveResponse.status, 200, 'GitHub guest artifact download failed');
  assert.equal(archiveResponse.headers.get('content-length'), String(archiveSize), 'Unexpected guest artifact size');
  const filename = join(directory, `${slot}.zip`);
  await writeFile(filename, Buffer.from(await archiveResponse.arrayBuffer()), { mode: 0o600 });
  return JSON.parse(python(['verify', slot, filename], config));
}

async function lightsail(action, args = []) {
  try {
    const { stdout } = await execFileAsync('aws', ['lightsail', action, ...args, '--region', 'sa-east-1', '--output', 'json'], {
      timeout: 40_000, env: { ...process.env, AWS_PAGER: '' },
    });
    return JSON.parse(stdout);
  } catch (error) {
    const reason = error.stderr?.match(/An error occurred \(([A-Za-z0-9]+)\)/)?.[1] ?? 'command failed';
    throw new Error(`Lightsail ${action}: ${reason}`);
  }
}

function isProbe(instance) {
  return instance.tags?.some(tag => tag.key === 'Project' && tag.value === 'mtg-liga-probe');
}

async function launch(core, directory, config) {
  const blueprint = process.env.AWS_LIGA_BLUEPRINT ?? 'ubuntu_24_04';
  assert(['ubuntu_24_04', 'amazon_linux_2023'].includes(blueprint), 'Unexpected Lightsail blueprint');
  const { blueprints } = await lightsail('get-blueprints');
  assert(blueprints.some(image => image.blueprintId === blueprint && image.isActive),
    'Requested Lightsail blueprint is unavailable in São Paulo');
  const { bundles } = await lightsail('get-bundles');
  assert(bundles.some(bundle => bundle.bundleId === 'small_3_1' && bundle.isActive && bundle.price <= 12),
    'Lightsail probe bundle is unavailable or exceeds the configured price');
  const { instances } = await lightsail('get-instances');
  assert(!instances.some(isProbe), 'An existing probe instance must be cleaned up before launching another');

  const revision = config.revision;
  const input = Buffer.from(JSON.stringify(config)).toString('base64');
  core.setSecret(input);
  const source = await readFile(guest, 'utf8');
  const rendered = (await readFile('scripts/aws-liga-artifact-launch.sh', 'utf8'))
    .replaceAll('__RUN_GIT_SHA__', revision)
    .replace('__RUN_RELAY_CONFIG__', () => input)
    .replace('__RUN_RELAY_PYTHON__', () => source);
  assert(Buffer.byteLength(rendered) <= 16_384, 'Lightsail launch script exceeds its size limit');
  const filename = join(directory, 'launch.sh');
  await writeFile(filename, rendered, { mode: 0o600 });
  const name = `mtg-liga-probe-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  const { operations } = await lightsail('create-instances', [
    '--instance-names', name, '--availability-zone', 'sa-east-1a', '--blueprint-id', blueprint,
    '--bundle-id', 'small_3_1', '--ip-address-type', 'ipv4', '--tags', 'key=Project,value=mtg-liga-probe',
    '--user-data', `file://${filename}`,
  ]);
  await rm(filename, { force: true });
  assert(operations.every(operation => operation.status !== 'Failed'), 'Lightsail did not launch the guest');
  core.info(`aws_liga_instance_created ${name} blueprint=${blueprint}`);

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const listed = await lightsail('get-instances');
    if (listed.instances.some(instance => instance.name === name && isProbe(instance) && instance.state?.name === 'running')) {
      const { operation } = await lightsail('put-instance-public-ports', ['--instance-name', name, '--port-infos', '[]']);
      assert(operation.status !== 'Failed', 'Lightsail could not close the guest firewall');
      core.info('aws_liga_firewall_closed');
      return;
    }
    await wait(8000);
  }
  throw new Error('Lightsail did not report the tagged guest running');
}

export async function runBridge(core, { selfTest = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'liga-relay-'));
  try {
    const revision = process.env.GITHUB_SHA;
    const attempt = process.env.GITHUB_RUN_ATTEMPT;
    assert(/^[a-f0-9]{40}$/.test(revision) && /^\d+$/.test(attempt), 'Invalid GitHub workflow metadata');
    const api = artifactApi(core);
    const prefix = selfTest ? 'liga-relay-self-test' : 'liga-relay-guest';
    const [boot, final] = await Promise.all([
      allocate(api, core, `${prefix}-boot-${attempt}`), allocate(api, core, `${prefix}-final-${attempt}`),
    ]);
    const key = randomBytes(32).toString('hex');
    core.setSecret(key);
    const config = { revision, key, uploads: { boot: boot.upload.href, final: final.upload.href } };

    if (selfTest) {
      assert.equal(await receive(api, core, directory, config, 'boot', boot), null);
      for (const [slot, artifact] of Object.entries({ boot, final })) {
        const filename = join(directory, 'fixture.json');
        await writeFile(filename, JSON.stringify({ stage: 'self-test' }), { mode: 0o600 });
        python(['stage', slot, filename], config);
        const packet = await receive(api, core, directory, config, slot, artifact);
        assert.equal(packet?.stage, 'self-test');
      }
      core.info('aws_liga_artifact_bridge_self_test_passed');
      return;
    }

    await launch(core, directory, config);
    let bootReceived = false;
    const bootDeadline = Date.now() + 180_000;
    const deadline = Date.now() + 24 * 60_000;
    while (Date.now() < deadline) {
      if (!bootReceived) {
        const packet = await receive(api, core, directory, config, 'boot', boot);
        if (packet) {
          assert.equal(packet.stage, 'boot');
          core.info('aws_liga_guest_boot_authenticated');
          bootReceived = true;
        }
      }
      const packet = await receive(api, core, directory, config, 'final', final);
      if (packet) {
        if (packet.stage === 'failed' && typeof packet.diagnostic === 'string') {
          core.info(`aws_liga_guest_diagnostic ${JSON.stringify(packet.diagnostic.slice(-1200))}`);
        }
        assert(packet.stage !== 'failed', `Lightsail guest stopped at ${String(packet.detail)} (exit ${packet.exitCode})`);
        assert.equal(packet.stage, 'complete');
        assert.equal(packet.report.environment, 'aws-sao-paulo');
        const report = JSON.stringify(packet.report, null, 2);
        const reportPath = process.env.AWS_LIGA_REPORT_PATH;
        await writeFile(reportPath, report + '\n', { mode: 0o600 });
        core.info(`AWS_LIGA_REPORT_BEGIN\n${report}\nAWS_LIGA_REPORT_END`);
        const acceptance = spawnSync('jq', ['-e', '-f', 'scripts/aws-liga-report.jq', reportPath], { timeout: 3000 });
        if (acceptance.status !== 0) {
          core.setFailed('Live price, stock and runtime not verified at two of five target stores');
          return;
        }
        core.info('aws_liga_production_acceptance_met');
        return;
      }
      if (!bootReceived && Date.now() >= bootDeadline) {
        // Keep the diagnosis useful without persisting ephemeral SSH keys.
        const name = `mtg-liga-probe-${process.env.GITHUB_RUN_ID}-${attempt}`;
        try {
          const details = await lightsail('get-instance-access-details', [
            '--instance-name', name, '--protocol', 'ssh',
            '--query', 'accessDetails.{hasAddress:ipAddress!=`null`,hasCertificate:certKey!=`null`,hostKeys:length(not_null(hostKeys,`[]`))}',
          ]);
          core.info(`aws_liga_guest_access_diagnostic ${JSON.stringify(details)}`);
        } catch (error) {
          core.info(`aws_liga_guest_access_diagnostic ${error.message}`);
        }
        throw new Error('No authenticated Lightsail guest boot packet within three minutes');
      }
      await wait(10_000);
    }
    throw new Error('No Lightsail guest result before the deadline');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
