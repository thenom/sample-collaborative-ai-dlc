import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const transfers = vi.hoisted(() => ({
  sendFileUpload: vi.fn(),
  resolveDownloadUrl: vi.fn(),
}));
vi.mock('@/services/file-transfers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/file-transfers')>()),
  ...transfers,
}));

import { CustomRulesSection } from './CustomRulesSection';
import type { CustomRule } from '@/services/projects';

const descriptor = {
  method: 'S3' as const,
  operation: 'GetObject' as const,
  bucket: 'artifacts',
  key: 'custom-rules/p1/standards.md',
  region: 'eu-west-1',
  credentials: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't', expiration: 'e' },
};

const renderSection = (docs: CustomRule[], overrides = {}) => {
  const props = {
    docs,
    onPresign: vi.fn(),
    onCommit: vi.fn().mockResolvedValue({ saved: true }),
    onRefresh: vi.fn().mockResolvedValue(undefined),
    canEdit: true,
    description: 'Rules.',
    onError: vi.fn(),
    onSuccess: vi.fn(),
    ...overrides,
  };
  render(<CustomRulesSection {...props} />);
  return props;
};

describe('CustomRulesSection file transfers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transfers.sendFileUpload.mockResolvedValue(undefined);
  });

  it('sends each file to its returned target as Markdown before committing', async () => {
    const target = { ...descriptor, operation: 'PutObject' as const };
    const props = renderSection([], {
      onPresign: vi.fn().mockResolvedValue({
        uploadUrls: [{ filename: 'standards.md', s3Key: target.key, uploadUrl: target }],
      }),
    });
    const file = new File(['# Rules'], 'standards.md', { type: 'text/markdown' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, file);
    await waitFor(() =>
      expect(props.onCommit).toHaveBeenCalledWith([{ filename: 'standards.md' }]),
    );
    expect(transfers.sendFileUpload).toHaveBeenCalledWith(target, file, {
      contentType: 'text/markdown',
    });
    expect(props.onSuccess).toHaveBeenCalledWith('Uploaded standards.md');
  });

  it('keeps a presigned download as a link', () => {
    renderSection([
      { filename: 'standards.md', s3Key: 'k', downloadUrl: 'https://bucket.example/get' },
    ]);
    expect(screen.getByTitle('Download').closest('a')).toHaveAttribute(
      'href',
      'https://bucket.example/get',
    );
  });

  it('reads a descriptor download on click and saves it under the rule name', async () => {
    transfers.resolveDownloadUrl.mockResolvedValue('blob:local/1');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderSection([{ filename: 'standards.md', s3Key: 'k', downloadUrl: descriptor }]);
    await userEvent.click(screen.getByTitle('Download'));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(transfers.resolveDownloadUrl).toHaveBeenCalledWith(descriptor);
    const link = click.mock.contexts[0] as HTMLAnchorElement;
    expect(link.href).toBe('blob:local/1');
    expect(link.download).toBe('standards.md');
    click.mockRestore();
  });

  it('requests an on-request download on click and saves the returned target', async () => {
    transfers.resolveDownloadUrl.mockResolvedValue('blob:local/2');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const onRequestDownload = vi.fn().mockResolvedValue({ downloadUrl: descriptor });
    renderSection([{ filename: 'standards.md', s3Key: 'k', download: 'on-request' }], {
      onRequestDownload,
    });
    const button = screen.getByTitle('Download');
    expect(button).toBeEnabled();
    expect(button.closest('a')).toBeNull();
    await userEvent.click(button);
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(onRequestDownload).toHaveBeenCalledWith('standards.md');
    expect(transfers.resolveDownloadUrl).toHaveBeenCalledWith(descriptor);
    const link = click.mock.contexts[0] as HTMLAnchorElement;
    expect(link.href).toBe('blob:local/2');
    expect(link.download).toBe('standards.md');
    click.mockRestore();
  });

  it('reports a failed on-request download', async () => {
    const props = renderSection(
      [{ filename: 'standards.md', s3Key: 'k', download: 'on-request' }],
      {
        onRequestDownload: vi.fn().mockRejectedValue(new Error('Sign in again to transfer files')),
      },
    );
    await userEvent.click(screen.getByTitle('Download'));
    await waitFor(() =>
      expect(props.onError).toHaveBeenCalledWith('Sign in again to transfer files'),
    );
    expect(transfers.resolveDownloadUrl).not.toHaveBeenCalled();
  });
});
