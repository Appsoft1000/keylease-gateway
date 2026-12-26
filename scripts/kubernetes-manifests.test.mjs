import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Keeps deploy/kubernetes in step with the proxy entrypoint, Dockerfile and
// documented environment. The manifests are read as text so the check needs no
// YAML dependency; the values asserted here are the ones the container uses.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

const manifestDir = join(root, 'deploy/kubernetes');
const configMap = read('deploy/kubernetes/configmap.yaml');
const deployment = read('deploy/kubernetes/deployment.yaml');
const service = read('deploy/kubernetes/service.yaml');
const kubernetesReadme = read('deploy/kubernetes/README.md');
const indexSource = read('packages/proxy/src/index.ts');
const dockerfile = read('packages/proxy/Dockerfile');

function match(source, pattern, label) {
  const result = pattern.exec(source);
  if (result === null) throw new Error(`${label} not found`);
  return result;
}

function configMapKeys() {
  const data = match(configMap, /^data:\n([\s\S]*)$/m, 'ConfigMap data')[1];
  return [...data.matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map(([, key]) => key);
}

function proxyEnvKeys() {
  const body = match(indexSource, /export interface ProxyEnv \{([\s\S]*?)\n\}/, 'ProxyEnv')[1];
  return [...body.matchAll(/^ {2}([A-Z][A-Z0-9_]*)\??:/gm)].map(([, key]) => key);
}

describe('deploy/kubernetes example', () => {
  it('only configures environment variables the proxy reads', () => {
    const known = new Set(proxyEnvKeys());
    for (const key of configMapKeys()) {
      expect(known.has(key), `ConfigMap sets unknown variable ${key}`).toBe(true);
    }
  });

  it('matches the deployed image layout', () => {
    // pnpm deploy puts the package contents at /app, so the entrypoint is
    // /app/dist/index.js and the build needs the root tsconfig it extends.
    expect(dockerfile).toMatch(/^COPY .*tsconfig\.base\.json \.\/$/m);
    expect(dockerfile).toMatch(/^CMD \["node", "dist\/index\.js"\]$/m);
  });

  it('uses the port the image exposes everywhere', () => {
    expect(dockerfile).toMatch(/^EXPOSE 8080$/m);
    expect(configMap).toMatch(/^ {2}PORT: "8080"$/m);
    expect(configMap).toMatch(/^ {2}HOST: 0\.0\.0\.0$/m);
    expect(deployment).toMatch(/^ {14}containerPort: 8080$/m);
    expect(service).toMatch(/^ {6}port: 8080$/m);
    expect(service).toMatch(/^ {6}targetPort: http$/m);
  });

  it('uses /healthz for liveness and /readyz for readiness', () => {
    const liveness = match(deployment, /livenessProbe:\n([\s\S]*?)\n {10}\w+:/, 'livenessProbe')[1];
    const readiness = match(deployment, /readinessProbe:\n([\s\S]*?)\n {10}\w+:/, 'readinessProbe')[1];
    expect(liveness).toContain('path: /healthz');
    expect(readiness).toContain('path: /readyz');
  });

  it('sources the gateway seed from a Secret and the rest from a ConfigMap', () => {
    const configMapName = match(configMap, /^ {2}name: (.+)$/m, 'ConfigMap name')[1];
    const configMapRef = match(deployment, /configMapRef:\n {16}name: (.+)/, 'configMapRef')[1];
    const secretRef = match(deployment, /secretRef:\n {16}name: (.+)/, 'secretRef')[1];
    expect(configMapRef).toBe(configMapName);
    expect(secretRef).toBe('keylease-proxy-secrets');
    expect(kubernetesReadme).toContain('`KEYLEASE_GATEWAY_SECRET`');
  });

  it('never commits a Secret manifest', () => {
    for (const file of readdirSync(manifestDir).filter((name) => name.endsWith('.yaml'))) {
      expect(read(join('deploy/kubernetes', file)), `${file} defines a Secret`).not.toMatch(
        /^kind: Secret$/m,
      );
    }
  });

  it('allows the proxy to drain before the pod is killed', () => {
    const grace = Number(
      match(deployment, /^ {6}terminationGracePeriodSeconds: (\d+)$/m, 'grace period')[1],
    );
    const drain = Number(
      match(configMap, /^ {2}KEYLEASE_SHUTDOWN_TIMEOUT_MS: "(\d+)"$/m, 'shutdown timeout')[1],
    );
    const preStop = Number(match(deployment, /command: \["sleep", "(\d+)"\]/, 'preStop')[1]);
    expect(grace * 1_000).toBeGreaterThan(drain + preStop * 1_000);
  });

  it('lets a cold pod receive the request that warms /readyz', () => {
    expect(service).toMatch(/^ {2}publishNotReadyAddresses: true$/m);
    expect(kubernetesReadme).toContain('publishNotReadyAddresses');
  });

  it('selects the Deployment pods from the Service', () => {
    const selector = match(
      service,
      /^ {2}selector:\n {4}app\.kubernetes\.io\/name: (.+)$/m,
      'Service selector',
    )[1];
    expect(deployment).toMatch(
      new RegExp(`^ {6}app\\.kubernetes\\.io/name: ${selector}$`, 'm'),
    );
  });

  it('is linked from the README container section', () => {
    expect(read('README.md')).toContain('](./deploy/kubernetes/README.md)');
  });
});
