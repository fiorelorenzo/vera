/** The files of an erased person where the installation keeps them in a bucket (`tenantErasureFiles.js`): an avatar has no record of its own. */
const mockObjects = new Set();

jest.mock('@librechat/api', () => ({
  initializeS3: () => ({
    send: async ({ input }) => {
      if (input.Key) {
        mockObjects.delete(input.Key);
        return {};
      }
      return {
        Contents: [...mockObjects]
          .filter((key) => key.startsWith(input.Prefix))
          .map((Key) => ({ Key })),
      };
    },
  }),
}));

const { createFileEraser } = require('../tenantErasureFiles');

const ADA = 'a'.repeat(24);
const BEA = 'b'.repeat(24);

it('removes every picture and upload under their own prefixes, avatars included, and no one else’s', async () => {
  const theirs = [
    `avatars/${ADA}/me.png`,
    `i/images/${ADA}/drawn.png`,
    `r/eu-test-1/uploads/${ADA}/notes.txt`,
  ];
  const stays = [`avatars/${BEA}/me.png`, `images/${ADA}/agent-face.png`];
  for (const key of [...theirs, ...stays]) {
    mockObjects.add(key);
  }
  const files = createFileEraser({
    folders: { images: '/nonexistent/images', uploads: '/nonexistent/uploads' },
    env: { AWS_BUCKET_NAME: 'bucket', AWS_REGION: 'eu-test-1' },
  });
  const options = { kept: [`https://bucket.example.com/images/${ADA}/agent-face.png?x=1`] };

  expect(await files.erase(ADA, options)).toBe(theirs.length);
  expect([...mockObjects].sort()).toEqual(stays.sort());
  expect(await files.count(ADA, options)).toBe(0);
});
