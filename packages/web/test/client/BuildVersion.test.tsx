import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { BuildVersion } from '../../client/src/components/BuildVersion.js';

vi.mock('../../client/src/api.js', () => ({ api: { getBuild: vi.fn() } }));

import { api } from '../../client/src/api.js';

const getBuild = api.getBuild as ReturnType<typeof vi.fn>;

describe('BuildVersion (the page foot)', () => {
  beforeEach(() => { getBuild.mockReset(); });

  it('shows the version of a build cut from a release tag', async () => {
    getBuild.mockResolvedValue({ version: '0.3.0' });
    render(<BuildVersion />);
    expect(await screen.findByText('AgentFactory 0.3.0')).toBeInTheDocument();
  });

  it('shows how far past the tag a later build is', async () => {
    getBuild.mockResolvedValue({ version: '0.3.0-2-gabc1234' });
    render(<BuildVersion />);
    expect(await screen.findByText('AgentFactory 0.3.0-2-gabc1234')).toBeInTheDocument();
  });

  it('gives the version in its tooltip as git wrote it, since the foot is set in capitals', async () => {
    getBuild.mockResolvedValue({ version: '0.3.0-2-gabc1234' });
    render(<BuildVersion />);
    expect(await screen.findByTitle('The board runs AgentFactory 0.3.0-2-gabc1234')).toBeInTheDocument();
  });

  it('names a build that was given no version instead of showing 0.0.0', async () => {
    getBuild.mockResolvedValue({ version: '0.0.0' });
    render(<BuildVersion />);
    expect(await screen.findByText('AgentFactory unversioned build')).toBeInTheDocument();
    expect(screen.queryByText(/0\.0\.0/)).not.toBeInTheDocument();
  });

  it('shows nothing while the board has not answered, or cannot', async () => {
    getBuild.mockRejectedValue(new Error('older board: 404'));
    const { container } = render(<BuildVersion />);
    await waitFor(() => expect(getBuild).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
