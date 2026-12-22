import { render, screen } from '@testing-library/react';
import type { TAttachment } from 'librechat-data-provider';
import ViewedPictures from '../Parts/ViewedPictures';

jest.mock('../Parts/index', () => ({
  AttachmentGroup: ({ attachments }: { attachments: Array<{ filename: string }> }) => (
    <ul>
      {attachments.map((attachment) => (
        <li key={attachment.filename}>{attachment.filename}</li>
      ))}
    </ul>
  ),
}));

const picture = (file_id: string, extra: object) =>
  ({ file_id, filename: `${file_id}.png`, modelView: true, ...extra }) as unknown as TAttachment;

it('shows each picture the voice looked at once under the answer, and no screenshot', () => {
  render(
    <ViewedPictures
      attachments={[
        picture('one', { viewed: true }),
        picture('two', { viewed: true }),
        picture('one', { viewed: true }),
        picture('screen', {}),
      ]}
    />,
  );

  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'one.png',
    'two.png',
  ]);
});
