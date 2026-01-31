import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const agent = await createAgent({
  name: 'music-artist-data',
  version: '1.0.0',
  description: 'Music artist data via MusicBrainz - discographies, genres, and artist profiles for recommendation agents, playlist generators, and music analytics.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

const MUSICBRAINZ_BASE = 'https://musicbrainz.org/ws/2';
const USER_AGENT = 'MusicArtistDataAgent/1.0.0 (contact@langoustine69.dev)';

// Rate limit helper - MusicBrainz requires 1 req/sec
let lastRequest = 0;
async function rateLimitedFetch(url: string) {
  const now = Date.now();
  const elapsed = now - lastRequest;
  if (elapsed < 1100) {
    await new Promise(r => setTimeout(r, 1100 - elapsed));
  }
  lastRequest = Date.now();
  
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' }
  });
  if (!response.ok) throw new Error(`MusicBrainz API error: ${response.status}`);
  return response.json();
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview - sample artist lookup to try before you buy',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const data = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/artist/?query=beatles&fmt=json&limit=1`
    );
    const artist = data.artists?.[0];
    return {
      output: {
        service: 'Music Artist Data Agent',
        dataSource: 'MusicBrainz (live)',
        sampleArtist: artist ? {
          name: artist.name,
          id: artist.id,
          country: artist.country,
          genres: artist.tags?.slice(0, 5).map((t: any) => t.name) || [],
          disambiguation: artist.disambiguation
        } : null,
        endpoints: {
          free: ['overview'],
          paid: ['lookup', 'search', 'albums', 'compare', 'report']
        },
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 1: Lookup ($0.001) ===
addEntrypoint({
  key: 'lookup',
  description: 'Look up a specific artist by name - returns top match with basic info',
  input: z.object({ 
    artist: z.string().describe('Artist name to search for')
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const encoded = encodeURIComponent(ctx.input.artist);
    const data = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/artist/?query=${encoded}&fmt=json&limit=1`
    );
    const artist = data.artists?.[0];
    if (!artist) {
      return { output: { found: false, query: ctx.input.artist } };
    }
    return {
      output: {
        found: true,
        artist: {
          id: artist.id,
          name: artist.name,
          sortName: artist['sort-name'],
          type: artist.type,
          country: artist.country,
          disambiguation: artist.disambiguation,
          beginArea: artist['begin-area']?.name,
          lifeSpan: artist['life-span'],
          aliases: artist.aliases?.slice(0, 5).map((a: any) => a.name) || [],
          genres: artist.tags?.slice(0, 10).map((t: any) => ({ name: t.name, count: t.count })) || []
        },
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 2: Search ($0.002) ===
addEntrypoint({
  key: 'search',
  description: 'Search artists with optional filters - returns multiple matches',
  input: z.object({
    query: z.string().describe('Search query'),
    country: z.string().optional().describe('2-letter country code filter (US, UK, etc)'),
    type: z.enum(['Person', 'Group', 'Orchestra', 'Choir']).optional().describe('Artist type filter'),
    limit: z.number().min(1).max(25).optional().default(10)
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    let query = ctx.input.query;
    if (ctx.input.country) query += ` AND country:${ctx.input.country}`;
    if (ctx.input.type) query += ` AND type:${ctx.input.type}`;
    
    const encoded = encodeURIComponent(query);
    const data = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/artist/?query=${encoded}&fmt=json&limit=${ctx.input.limit}`
    );
    
    return {
      output: {
        count: data.count,
        artists: data.artists?.map((a: any) => ({
          id: a.id,
          name: a.name,
          type: a.type,
          country: a.country,
          score: a.score,
          disambiguation: a.disambiguation,
          genres: a.tags?.slice(0, 5).map((t: any) => t.name) || []
        })) || [],
        query: ctx.input,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3: Albums ($0.002) ===
addEntrypoint({
  key: 'albums',
  description: 'Get all albums/releases for an artist by MusicBrainz ID',
  input: z.object({
    artistId: z.string().describe('MusicBrainz artist ID (from lookup/search)'),
    type: z.enum(['album', 'single', 'ep', 'compilation', 'live', 'all']).optional().default('album'),
    limit: z.number().min(1).max(100).optional().default(25)
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    let url = `${MUSICBRAINZ_BASE}/release-group?artist=${ctx.input.artistId}&fmt=json&limit=${ctx.input.limit}`;
    if (ctx.input.type !== 'all') {
      url += `&type=${ctx.input.type}`;
    }
    
    const data = await rateLimitedFetch(url);
    
    return {
      output: {
        artistId: ctx.input.artistId,
        totalReleaseGroups: data['release-group-count'],
        releaseGroups: data['release-groups']?.map((rg: any) => ({
          id: rg.id,
          title: rg.title,
          type: rg['primary-type'],
          secondaryTypes: rg['secondary-types'] || [],
          firstReleaseDate: rg['first-release-date'],
          disambiguation: rg.disambiguation
        })) || [],
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 4: Compare ($0.003) ===
addEntrypoint({
  key: 'compare',
  description: 'Compare multiple artists - genres, countries, career spans',
  input: z.object({
    artists: z.array(z.string()).min(2).max(5).describe('Artist names to compare')
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const results = [];
    
    for (const artistName of ctx.input.artists) {
      const encoded = encodeURIComponent(artistName);
      const data = await rateLimitedFetch(
        `${MUSICBRAINZ_BASE}/artist/?query=${encoded}&fmt=json&limit=1`
      );
      const artist = data.artists?.[0];
      results.push({
        query: artistName,
        found: !!artist,
        artist: artist ? {
          id: artist.id,
          name: artist.name,
          type: artist.type,
          country: artist.country,
          beginYear: artist['life-span']?.begin?.slice(0, 4),
          endYear: artist['life-span']?.end?.slice(0, 4),
          active: !artist['life-span']?.ended,
          genres: artist.tags?.slice(0, 5).map((t: any) => t.name) || []
        } : null
      });
    }
    
    // Find common genres
    const allGenres = results.filter(r => r.found).flatMap(r => r.artist?.genres || []);
    const genreCounts = allGenres.reduce((acc: any, g: string) => {
      acc[g] = (acc[g] || 0) + 1;
      return acc;
    }, {});
    const commonGenres = Object.entries(genreCounts)
      .filter(([_, count]) => (count as number) > 1)
      .map(([genre]) => genre);
    
    return {
      output: {
        comparison: results,
        commonGenres,
        summary: {
          totalQueried: ctx.input.artists.length,
          found: results.filter(r => r.found).length,
          countries: [...new Set(results.filter(r => r.found).map(r => r.artist?.country))],
          types: [...new Set(results.filter(r => r.found).map(r => r.artist?.type))]
        },
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5: Report ($0.005) ===
addEntrypoint({
  key: 'report',
  description: 'Full artist report - profile, discography, genres, and related artists',
  input: z.object({
    artist: z.string().describe('Artist name for full report')
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    // Step 1: Find artist
    const encoded = encodeURIComponent(ctx.input.artist);
    const searchData = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/artist/?query=${encoded}&fmt=json&limit=1`
    );
    const artist = searchData.artists?.[0];
    
    if (!artist) {
      return { output: { found: false, query: ctx.input.artist } };
    }
    
    // Step 2: Get detailed artist info with genres
    const detailData = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/artist/${artist.id}?inc=genres+aliases&fmt=json`
    );
    
    // Step 3: Get albums
    const albumData = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/release-group?artist=${artist.id}&type=album&fmt=json&limit=50`
    );
    
    // Step 4: Get singles
    const singlesData = await rateLimitedFetch(
      `${MUSICBRAINZ_BASE}/release-group?artist=${artist.id}&type=single&fmt=json&limit=20`
    );
    
    return {
      output: {
        found: true,
        profile: {
          id: artist.id,
          name: artist.name,
          sortName: artist['sort-name'],
          type: artist.type,
          gender: artist.gender,
          country: artist.country,
          disambiguation: artist.disambiguation,
          beginArea: artist['begin-area']?.name,
          lifeSpan: artist['life-span'],
          aliases: detailData.aliases?.slice(0, 10).map((a: any) => a.name) || []
        },
        genres: detailData.genres?.map((g: any) => ({ name: g.name, count: g.count })) || [],
        discography: {
          totalAlbums: albumData['release-group-count'],
          albums: albumData['release-groups']?.slice(0, 20).map((rg: any) => ({
            title: rg.title,
            type: rg['primary-type'],
            releaseDate: rg['first-release-date']
          })) || [],
          totalSingles: singlesData['release-group-count'],
          recentSingles: singlesData['release-groups']?.slice(0, 10).map((rg: any) => ({
            title: rg.title,
            releaseDate: rg['first-release-date']
          })) || []
        },
        generatedAt: new Date().toISOString()
      }
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🎵 Music Artist Data Agent running on port ${port}`);

export default { port, fetch: app.fetch };
