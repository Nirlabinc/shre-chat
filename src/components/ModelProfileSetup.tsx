import { useCallback, useEffect, useState } from 'react';

type CredentialMode = 'system_provider' | 'api_key' | 'oauth_subscription';

interface ModelOption {
  id: string;
  name: string;
  provider: string;
  tier?: string | null;
  capabilityScore?: number | null;
  local?: boolean;
}

interface ModelOptionsResponse {
  systemModel: { modelId: string; label: string };
  credentialModes: Array<{ id: CredentialMode; label: string }>;
  models: ModelOption[];
}

interface ModelProfileResponse {
  profile: {
    modelId: string;
    credentialMode: CredentialMode;
    backupModelIds: string[];
    autoUpgrade?: boolean;
    verificationStatus: 'verified' | 'pending' | 'failed';
  };
}

export function ModelProfileSetup() {
  const [options, setOptions] = useState<ModelOptionsResponse | null>(null);
  const [modelId, setModelId] = useState('');
  const [credentialMode, setCredentialMode] = useState<CredentialMode>('system_provider');
  const [apiKey, setApiKey] = useState('');
  const [backupModelIds, setBackupModelIds] = useState<string[]>([]);
  const [autoUpgrade, setAutoUpgrade] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const selectedModel = options?.models.find((model) => model.id === modelId);

  const load = useCallback(async () => {
    const [optionsRes, profileRes] = await Promise.all([
      fetch('/api/router/v1/model-onboarding/options?agentId=shre'),
      fetch('/api/router/v1/model-onboarding/profile?agentId=shre'),
    ]);
    if (!optionsRes.ok || !profileRes.ok) throw new Error('Could not load model profile');
    const optionsData: ModelOptionsResponse = await optionsRes.json();
    const profileData: ModelProfileResponse = await profileRes.json();
    setOptions(optionsData);
    setModelId(profileData.profile.modelId || optionsData.systemModel.modelId);
    setCredentialMode(profileData.profile.credentialMode || 'system_provider');
    setBackupModelIds(profileData.profile.backupModelIds || []);
    setAutoUpgrade(profileData.profile.autoUpgrade !== false);
  }, []);

  useEffect(() => {
    load().catch((err) => setStatus(err.message || 'Could not load model profile'));
  }, [load]);

  async function save() {
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch('/api/router/v1/model-onboarding/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: 'shre',
          modelId,
          credentialMode,
          apiKey: credentialMode === 'api_key' ? apiKey : undefined,
          backupModelIds,
          autoUpgrade,
          upgradePolicy: {
            scope: autoUpgrade ? 'provider_tier' : 'pinned',
            minCapabilityScore:
              typeof selectedModel?.capabilityScore === 'number'
                ? selectedModel.capabilityScore
                : 0,
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 202 && data.authUrl) {
        window.open(data.authUrl, '_blank', 'noopener,noreferrer');
        setStatus('Finish provider login, then save again to verify.');
        return;
      }
      if (!res.ok || data.profile?.verificationStatus !== 'verified') {
        throw new Error(data.error || data.verification?.error || 'Model verification failed');
      }
      setApiKey('');
      setStatus('Default model updated');
    } catch (err: unknown) {
      setStatus(err instanceof Error ? err.message : 'Could not update model profile');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="px-3 py-3 space-y-2" style={{ color: 'var(--c-text-2)' }}>
      <select
        value={modelId}
        onChange={(event) => setModelId(event.target.value)}
        className="w-full rounded-lg px-2 py-2 text-xs"
        style={{
          background: 'var(--c-bg-3)',
          border: '1px solid var(--c-border-2)',
          color: 'var(--c-text-1)',
        }}
      >
        {(options?.models || []).map((model) => (
          <option key={model.id} value={model.id}>
            {model.name} ({model.provider})
          </option>
        ))}
      </select>

      <select
        value={credentialMode}
        onChange={(event) => setCredentialMode(event.target.value as CredentialMode)}
        className="w-full rounded-lg px-2 py-2 text-xs"
        style={{
          background: 'var(--c-bg-3)',
          border: '1px solid var(--c-border-2)',
          color: 'var(--c-text-1)',
        }}
      >
        {(options?.credentialModes || []).map((mode) => (
          <option key={mode.id} value={mode.id}>
            {mode.label}
          </option>
        ))}
      </select>

      {credentialMode === 'api_key' && (
        <input
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="Provider API key"
          className="w-full rounded-lg px-2 py-2 text-xs"
          style={{
            background: 'var(--c-bg-3)',
            border: '1px solid var(--c-border-2)',
            color: 'var(--c-text-1)',
          }}
        />
      )}

      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={autoUpgrade}
          onChange={(event) => setAutoUpgrade(event.target.checked)}
        />
        Auto-upgrade within provider tier
      </label>

      {options && options.models.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {options.models
            .filter((model) => model.id !== modelId)
            .slice(0, 5)
            .map((model) => (
              <button
                key={model.id}
                onClick={() =>
                  setBackupModelIds((prev) =>
                    prev.includes(model.id)
                      ? prev.filter((id) => id !== model.id)
                      : [...prev, model.id],
                  )
                }
                className="px-2 py-1 rounded-full text-[10px]"
                style={{
                  border: `1px solid ${
                    backupModelIds.includes(model.id) ? 'var(--c-accent)' : 'var(--c-border-2)'
                  }`,
                  color: backupModelIds.includes(model.id) ? 'var(--c-accent)' : 'var(--c-text-3)',
                }}
              >
                {model.name}
              </button>
            ))}
        </div>
      )}

      <button
        onClick={save}
        disabled={saving || !modelId}
        className="w-full px-3 py-2 rounded-lg text-xs font-medium"
        style={{
          background: saving || !modelId ? 'var(--c-bg-3)' : 'var(--c-accent)',
          color: saving || !modelId ? 'var(--c-text-5)' : '#fff',
        }}
      >
        {saving ? 'Saving...' : 'Save Default Model'}
      </button>

      {status && (
        <div className="text-[11px] leading-relaxed" style={{ color: 'var(--c-text-4)' }}>
          {status}
        </div>
      )}
    </div>
  );
}
