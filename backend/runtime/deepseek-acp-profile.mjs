import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function configFor(patches, id, name) {
  return patches.findLast(patch => patch.id === id && (!patch.name || patch.name === name) &&
    !patch.insert && Object.hasOwn(patch, 'config'))?.config;
}

export function desktopModelOverlay(acp, desktop, shared) {
  const overlay = [];
  const [acpProviders, desktopProviders, sharedProviders] = [acp, desktop, shared].map(patches =>
    configFor(patches, 'llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai')?.providers);
  if (desktopProviders && Object.keys(desktopProviders).length) {
    // DSH replaces an entry's config as a whole. Preserve the ACP-only routes and shared preferences.
    overlay.push({ id: 'llm-pi-ai', config: { providers: { ...acpProviders, ...desktopProviders, ...sharedProviders } } });
  }
  const desktopDefault = configFor(desktop, 'agent-default-model', '@deepseek-ai/dsh-agent-default-model');
  const sharedDefault = configFor(shared, 'agent-default-model', '@deepseek-ai/dsh-agent-default-model');
  const chosenDefault = sharedDefault ?? desktopDefault;
  if (typeof chosenDefault?.provider === 'string' && typeof chosenDefault.model === 'string') {
    const { provider, model, reasoningEffort } = chosenDefault;
    overlay.push({ id: 'agent-default-model', config: { provider, model, reasoningEffort } });
    // The shipped ACP transport explicitly selects a model and overrides the shared agent default.
    const acpOptions = configFor(shared, 'acp', '@deepseek-ai/dsh-acp') ?? configFor(acp, 'acp', '@deepseek-ai/dsh-acp');
    overlay.push({ id: 'acp', config: { ...acpOptions, provider, model } });
  }
  return overlay;
}

const overlayPath = process.env.OUR_FUTURE_DSH_MODEL_OVERLAY;
if (overlayPath) {
  delete process.env.OUR_FUTURE_DSH_MODEL_OVERLAY;
  try {
    // This preload runs inside DSH's packaged Electron Node runtime, which can read its bundled ASAR modules.
    const vendor = dirname(process.argv[1]);
    const { loadOptionalPatches } = await import(pathToFileURL(join(vendor, '..', '..', 'dsh-app-boot', 'lib', 'index.js')).href);
    const profileHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
    const load = path => loadOptionalPatches('our-future', path) ?? [];
    const overlay = desktopModelOverlay(
      load(join(profileHome, 'profiles', 'acp', 'cordis.patch.yml')),
      load(join(profileHome, 'profiles', 'desktop', 'cordis.patch.yml')),
      load(join(profileHome, 'cordis.patch.yml')),
    );
    writeFileSync(overlayPath, JSON.stringify(overlay), { flag: 'wx', mode: 0o600 });
  } catch {
    process.stderr.write('our-future-dsh-model-profile-unavailable\n', () => process.exit(1));
  }
}
