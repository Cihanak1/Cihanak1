import { readFile, writeFile } from 'node:fs/promises';

const owner = process.env.GITHUB_REPOSITORY_OWNER;
const token = process.env.GITHUB_TOKEN;
if (!owner || !token) throw new Error('GitHub repository owner and token are required.');

async function query(source, variables) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: source, variables }),
  });
  if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (payload.errors?.length || !payload.data) {
    throw new Error('GitHub GraphQL did not return complete data.');
  }
  return payload.data;
}

const reposQuery = `
  query($owner: String!, $after: String) {
    user(login: $owner) {
      repositories(first: 30, after: $after, privacy: PUBLIC, isFork: false, ownerAffiliations: OWNER) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isPrivate isFork owner { login } stargazerCount
          languages(first: 100) {
            pageInfo { hasNextPage endCursor }
            edges { size node { name } }
          }
        }
      }
    }
  }
`;
const languagesQuery = `
  query($id: ID!, $after: String) {
    node(id: $id) {
      ... on Repository {
        languages(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          edges { size node { name } }
        }
      }
    }
  }
`;

const sizes = new Map();
let repoCount = 0;
let stars = 0;
let totalBytes = 0;
let after = null;
do {
  const { user } = await query(reposQuery, { owner, after });
  if (!user) throw new Error('GitHub profile was not found.');
  const { nodes, pageInfo } = user.repositories;
  for (const repo of nodes) {
    if (repo.isPrivate || repo.isFork || repo.owner.login.toLowerCase() !== owner.toLowerCase()) {
      throw new Error('GitHub returned a repository outside the public owner scope.');
    }
    repoCount++;
    stars += repo.stargazerCount;
    let languages = repo.languages;
    for (;;) {
      for (const { size, node } of languages.edges) {
        sizes.set(node.name, (sizes.get(node.name) ?? 0) + size);
        totalBytes += size;
      }
      if (!languages.pageInfo.hasNextPage) break;
      const data = await query(languagesQuery, { id: repo.id, after: languages.pageInfo.endCursor });
      languages = data.node.languages;
    }
  }
  after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
} while (after);

const top = [...sizes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
const date = new Date();
const profiles = [
  {
    file: 'README.md', heading: 'GitHub verileri', locale: 'tr-TR',
    counts: `${repoCount} açık kişisel depo · ${stars} yıldız`,
    label: 'Dil dağılımı', empty: 'Veri yok',
    note: value => `${value} tarihli GitHub API görünümü. Forklar hariç. Diller GitHub Linguist tarafından sayılan baytlara göre sıralanır.`,
  },
  {
    file: 'README_EN.md', heading: 'GitHub snapshot', locale: 'en-GB',
    counts: `${repoCount} public personal repositories · ${stars} stars`,
    label: 'Language distribution', empty: 'No language data',
    note: value => `GitHub API snapshot on ${value}. Excludes forks. Languages are ranked by bytes counted by GitHub Linguist.`,
  },
];

const updates = await Promise.all(profiles.map(async profile => {
  const source = await readFile(profile.file, 'utf8');
  const header = `## ${profile.heading}\n\n`;
  const start = source.indexOf(header);
  if (start < 0 || source.indexOf(header, start + header.length) >= 0) {
    throw new Error(`Expected exactly one statistics heading in ${profile.file}.`);
  }
  const statsStart = start + header.length;
  const tail = source.slice(statsStart);
  const match = tail.match(/^([^\n]+\n\n[^\n]+)\n\n([^\n]+)(?=\n|$)/);
  if (!match || !match[1].includes(`**${profile.label}:**`) || !match[2].includes('GitHub API')) {
    throw new Error(`Unexpected statistics layout in ${profile.file}.`);
  }
  const format = new Intl.NumberFormat(profile.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const distribution = totalBytes
    ? top.map(([language, bytes]) => `${language} ${format.format(100 * bytes / totalBytes)}%`).join(' · ')
    : profile.empty;
  const data = `${profile.counts}\n\n**${profile.label}:** ${distribution}`;
  const dateLabel = new Intl.DateTimeFormat(profile.locale, { dateStyle: 'long', timeZone: 'Europe/Istanbul' }).format(date);
  return { file: profile.file, source, statsStart, length: match[0].length, changed: match[1] !== data,
    replacement: `${data}\n\n${profile.note(dateLabel)}` };
}));

if (updates.some(update => update.changed)) {
  for (const { file, source, statsStart, length, replacement } of updates) {
    await writeFile(file, source.slice(0, statsStart) + replacement + source.slice(statsStart + length), 'utf8');
  }
  console.log('Updated the two public statistics snapshots.');
} else {
  console.log('The published statistics are unchanged.');
}
