'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';

const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2 MB
const MIN_DIMENSION = 100;
const ALLOWED_TYPES = ['image/png', 'image/jpeg'];
const BUCKET = 'cooperative-branding';
const DEFAULT_LOGO = '/images/solarproof-logo.svg';
const DEFAULT_COLOR = '#0F766E';

interface CooperativeSettings {
  id?: string;
  cooperative_id: string;
  logo_url: string | null;
  primary_color: string | null;
}

interface ValidationResult {
  valid: boolean;
  error?: string;
  width?: number;
  height?: number;
}

function validateImageFile(file: File): Promise<ValidationResult> {
  return new Promise((resolve) => {
    if (!ALLOWED_TYPES.includes(file.type)) {
      resolve({ valid: false, error: 'Only PNG and JPG images are allowed.' });
      return;
    }

    if (file.size > MAX_FILE_SIZE) {
      resolve({ valid: false, error: 'Image must be 2 MB or smaller.' });
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      const { naturalWidth: width, naturalHeight: height } = img;
      URL.revokeObjectURL(objectUrl);

      if (width < MIN_DIMENSION || height < MIN_DIMENSION) {
        resolve({
          valid: false,
          error: `Image must be at least ${MIN_DIMENSION}x${MIN_DIMENSION} px (got ${width}x${height} px).`,
          width,
          height,
        });
        return;
      }

      resolve({ valid: true, width, height });
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({ valid: false, error: 'Could not read the selected image.' });
    };

    img.src = objectUrl;
  });
}

function sanitizeFileName(name: string): string {
  const base = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.length > 0 ? base : 'logo';
}

export default function BrandingSettingsPage() {
  const supabase = useMemo(() => createClient(), []);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [cooperativeId, setCooperativeId] = useState<string | null>(null);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [primaryColor, setPrimaryColor] = useState<string>(DEFAULT_COLOR);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);

      try {
        const {
          data: { user },
          error: userError,
        } = await supabase.auth.getUser();

        if (userError) throw userError;
        if (!user) {
          if (!cancelled) setError('You must be signed in to manage branding.');
          return;
        }

        const { data: membership, error: membershipError } = await supabase
          .from('cooperative_members')
          .select('cooperative_id')
          .eq('user_id', user.id)
          .limit(1)
          .maybeSingle();

        if (membershipError) throw membershipError;

        if (!membership?.cooperative_id) {
          if (!cancelled) setError('No cooperative is associated with your account.');
          return;
        }

        if (cancelled) return;
        setCooperativeId(membership.cooperative_id);

        const { data: settings, error: settingsError } = await supabase
          .from('cooperative_settings')
          .select('id, cooperative_id, logo_url, primary_color')
          .eq('cooperative_id', membership.cooperative_id)
          .maybeSingle();

        if (settingsError) throw settingsError;

        if (!cancelled && settings) {
          setLogoUrl(settings.logo_url ?? null);
          setPrimaryColor(settings.primary_color ?? DEFAULT_COLOR);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load branding settings.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();

    return () => {
      cancelled = true;
    };
  }, [supabase]);

  useEffect(() => {
    if (!selectedFile) {
      setPreviewUrl(null);
      return;
    }

    const url = URL.createObjectURL(selectedFile);
    setPreviewUrl(url);

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [selectedFile]);

  const handleFileChange = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    setError(null);
    setSuccess(null);

    const file = event.target.files?.[0];
    if (!file) {
      setSelectedFile(null);
      return;
    }

    const result = await validateImageFile(file);
    if (!result.valid) {
      setError(result.error ?? 'Invalid image.');
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setSelectedFile(file);
  }, []);

  const handleRemoveSelected = useCallback(() => {
    setSelectedFile(null);
    setError(null);
    setSuccess(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, []);

  const handleSave = useCallback(async () => {
    if (!cooperativeId) {
      setError('No cooperative is associated with your account.');
      return;
    }

    setSaving(true);
    setError(null);
    setSuccess(null);

    try {
      let nextLogoUrl = logoUrl;

      if (selectedFile) {
        setUploading(true);

        const filePath = `${cooperativeId}/${Date.now()}-${sanitizeFileName(selectedFile.name)}`;

        const { error: uploadError } = await supabase.storage
          .from(BUCKET)
          .upload(filePath, selectedFile, {
            cacheControl: '3600',
            upsert: true,
            contentType: selectedFile.type,
          });

        if (uploadError) throw uploadError;

        const { data: publicUrlData } = supabase.storage.from(BUCKET).getPublicUrl(filePath);
        nextLogoUrl = publicUrlData.publicUrl;
      }

      const payload = {
        cooperative_id: cooperativeId,
        logo_url: nextLogoUrl,
        primary_color: primaryColor,
      };

      const { error: upsertError } = await supabase
        .from('cooperative_settings')
        .upsert(payload, { onConflict: 'cooperative_id' });

      if (upsertError) throw upsertError;

      setLogoUrl(nextLogoUrl);
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setSuccess('Branding settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save branding settings.');
    } finally {
      setUploading(false);
      setSaving(false);
    }
  }, [cooperativeId, logoUrl, primaryColor, selectedFile, supabase]);

  const handleResetLogo = useCallback(async () => {
    if (!cooperativeId) return;

    setSaving(true);
    setError(null);
    setSuccess(null);

    try {
      const { error: updateError } = await supabase
        .from('cooperative_settings')
        .upsert(
          {
            cooperative_id: cooperativeId,
            logo_url: null,
            primary_color: primaryColor,
          },
          { onConflict: 'cooperative_id' },
        );

      if (updateError) throw updateError;

      setLogoUrl(null);
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setSuccess('Logo reset to the default SolarProof logo.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset logo.');
    } finally {
      setSaving(false);
    }
  }, [cooperativeId, primaryColor, supabase]);

  const displayedLogo = previewUrl ?? logoUrl ?? DEFAULT_LOGO;
  const isDefaultLogo = !previewUrl && !logoUrl;
  const busy = saving || uploading;

  return (
    <main className="mx-auto max-w-3xl px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Branding</h1>
          <p className="mt-1 text-sm text-gray-600">
            Customise your cooperative&apos;s logo and primary colour.
          </p>
        </div>
        <Link
          href="/settings"
          className="text-sm font-medium text-gray-600 hover:text-gray-900"
        >
          Back to settings
        </Link>
      </div>

      {loading ? (
        <p className="text-sm text-gray-600">Loading branding settings…</p>
      ) : (
        <div className="space-y-8">
          {error && (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {error}
            </div>
          )}

          {success && (
            <div
              role="status"
              className="rounded-md border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700"
            >
              {success}
            </div>
          )}

          <section className="rounded-lg border border-gray-200 bg-white p-6">
            <h2 className="text-lg font-medium text-gray-900">Logo</h2>
            <p className="mt-1 text-sm text-gray-600">
              Upload a PNG or JPG image, max 2 MB, at least 100x100 px. If no logo is set, the
              default SolarProof logo is shown.
            </p>

            <div className="mt-4 flex flex-col gap-6 sm:flex-row sm:items-center">
              <div className="flex h-32 w-32 items-center justify-center overflow-hidden rounded-lg border border-gray-200 bg-gray-50">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={displayedLogo}
                  alt="Cooperative logo preview"
                  className="h-full w-full object-contain"
                />
              </div>

              <div className="flex-1 space-y-3">
                <div>
                  <label
                    htmlFor="logo-upload"
                    className="block text-sm font-medium text-gray-700"
                  >
                    Upload logo
                  </label>
                  <input
                    ref={fileInputRef}
                    id="logo-upload"
                    type="file"
                    accept="image/png,image/jpeg"
                    onChange={handleFileChange}
                    disabled={busy}
                    className="mt-1 block w-full text-sm text-gray-700 file:mr-4 file:rounded-md file:border-0 file:bg-gray-100 file:px-4 file:py-2 file:text-sm file:font-medium file:text-gray-700 hover:file:bg-gray-200 disabled:opacity-50"
                  />
                </div>

                {selectedFile && (
                  <p className="text-xs text-gray-600">
                    Selected: {selectedFile.name} ({(selectedFile.size / 1024).toFixed(0)} KB)
                  </p>
                )}

                {isDefaultLogo && (
                  <p className="text-xs text-gray-500">
                    Currently using the default SolarProof logo.
                  </p>
                )}

                <div className="flex flex-wrap gap-2">
                  {selectedFile && (
                    <button
                      type="button"
                      onClick={handleRemoveSelected}
                      disabled={busy}
                      className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                      Cancel selection
                    </button>
                  )}
                  {logoUrl && (
                    <button
                      type="button"
                      onClick={handleResetLogo}
                      disabled={busy}
                      className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                      Reset to default logo
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>

          <section className="rounded-lg border border-gray-200 bg-white p-6">
            <h2 className="text-lg font-medium text-gray-900">Primary colour</h2>
            <p className="mt-1 text-sm text-gray-600">
              Used for accents on your cooperative&apos;s public profile.
            </p>

            <div className="mt-4 flex items-center gap-4">
              <input
                id="primary-color"
                type="color"
                value={primaryColor}
                onChange={(e) => setPrimaryColor(e.target.value)}
                disabled={busy}
                aria-label="Primary colour"
                className="h-10 w-14 cursor-pointer rounded border border-gray-300 bg-white p-1 disabled:opacity-50"
              />
              <input
                type="text"
                value={primaryColor}
                onChange={(e) => {
                  const value = e.target.value;
                  if (/^#[0-9a-fA-F]{0,6}$/.test(value)) {
                    setPrimaryColor(value);
                  }
                }}
                onBlur={(e) => {
                  if (!/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
                    setPrimaryColor(DEFAULT_COLOR);
                  }
                }}
                disabled={busy}
                aria-label="Primary colour hex value"
                className="w-32 rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 disabled:opacity-50"
              />
              <div
                className="h-10 flex-1 rounded-md border border-gray-200"
                style={{ backgroundColor: /^#[0-9a-fA-F]{6}$/.test(primaryColor) ? primaryColor : DEFAULT_COLOR }}
                aria-hidden="true"
              />
            </div>
          </section>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleSave}
              disabled={busy || !cooperativeId}
              className="rounded-md bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-50"
            >
              {uploading ? 'Uploading…' : saving ? 'Saving…' : 'Save branding'}
            </button>
          </div>
        </div>
      )}
    </main>
  );
}