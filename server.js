
const express = require("express");

const app = express();
const PORT = process.env.PORT || 3000;

const yearCache = new Map();
const placeUniverseCache = new Map();
const metadataCache = new Map();
let rolimonsCache = null;

const YEAR_CACHE_TIME = 30 * 60 * 1000;
const ROLIMONS_CACHE_TIME = 30 * 60 * 1000;
const PLACE_CACHE_TIME = 24 * 60 * 60 * 1000;
const METADATA_CACHE_TIME = 24 * 60 * 60 * 1000;

const MAX_PLACES_TO_SCAN = 2000;
const CONCURRENCY = 8;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function getJson(url, retries = 3) {
    for (let attempt = 0; attempt < retries; attempt++) {
        try {
            const response = await fetch(url, {
                headers: {
                    "User-Agent": "RobloxTimeMachine/1.0"
                }
            });

            if (response.status === 429) {
                await sleep(2000 * (attempt + 1));
                continue;
            }

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            return await response.json();
        } catch (error) {
            if (attempt === retries - 1) {
                throw error;
            }

            await sleep(1000 * (attempt + 1));
        }
    }

    return null;
}

async function mapLimit(items, limit, callback) {
    const results = new Array(items.length);
    let nextIndex = 0;

    async function worker() {
        while (true) {
            const index = nextIndex++;

            if (index >= items.length) {
                return;
            }

            results[index] = await callback(items[index], index);
        }
    }

    const workers = [];

    for (let i = 0; i < Math.min(limit, items.length); i++) {
        workers.push(worker());
    }

    await Promise.all(workers);

    return results;
}

function shuffle(array) {
    const shuffled = [...array];

    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));

        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }

    return shuffled;
}

async function getRolimonsGames() {
    if (
        rolimonsCache &&
        Date.now() - rolimonsCache.time < ROLIMONS_CACHE_TIME
    ) {
        return rolimonsCache.games;
    }

    console.log("Fetching Rolimons game list...");

    const data = await getJson(
        "https://api.rolimons.com/games/v1/gamelist"
    );

    if (!data || !data.games) {
        throw new Error("Invalid Rolimons API response.");
    }

    const games = [];

    for (const [placeId, details] of Object.entries(data.games)) {
        if (!Array.isArray(details)) continue;

        games.push({
            placeId: Number(placeId),
            name: details[0] || "Unknown Game",
            players: details[1] || 0,
            thumbnail: details[2] || null
        });
    }

    rolimonsCache = {
        time: Date.now(),
        games
    };

    console.log(`Rolimons returned ${games.length} games.`);

    return games;
}

async function getUniverseFromPlace(placeId) {
    const cached = placeUniverseCache.get(placeId);

    if (cached && Date.now() - cached.time < PLACE_CACHE_TIME) {
        return cached.universeId;
    }

    const url = `https://apis.roblox.com/universes/v1/places/${placeId}/universe`;

    try {
        const data = await getJson(url);

        if (!data || !data.universeId) {
            return null;
        }

        placeUniverseCache.set(placeId, {
            time: Date.now(),
            universeId: data.universeId
        });

        return data.universeId;
    } catch (error) {
        console.log(`Universe lookup failed for ${placeId}: ${error.message}`);
        return null;
    }
}

async function getGameMetadata(universeIds) {
    const allMetadata = [];

    const uncachedIds = [];

    for (const id of universeIds) {
        const cached = metadataCache.get(String(id));

        if (cached && Date.now() - cached.time < METADATA_CACHE_TIME) {
            allMetadata.push(cached.data);
        } else {
            uncachedIds.push(id);
        }
    }

    for (let i = 0; i < uncachedIds.length; i += 10) {
        const batch = uncachedIds.slice(i, i + 10);

        const url = `https://games.roblox.com/v1/games?universeIds=${batch.join(",")}`;

        try {
            const data = await getJson(url);

            if (data && data.data) {
                for (const game of data.data) {
                    metadataCache.set(String(game.id), {
                        time: Date.now(),
                        data: game
                    });

                    allMetadata.push(game);
                }
            }
        } catch (error) {
            console.log("Metadata request failed:", error.message);
        }

        await sleep(250);
    }

    return allMetadata;
}

async function findGames(year) {
    const cached = yearCache.get(year);

    if (cached && Date.now() - cached.time < YEAR_CACHE_TIME) {
        console.log(`Using cached results for ${year}`);
        return cached.data;
    }

    console.log(`Searching Rolimons for games from ${year}...`);

    const rolimonsGames = await getRolimonsGames();

    const sampledGames = shuffle(rolimonsGames).slice(
        0,
        MAX_PLACES_TO_SCAN
    );

    console.log(`Scanning ${sampledGames.length} games...`);

    const convertedGames = await mapLimit(
        sampledGames,
        CONCURRENCY,
        async game => {
            const universeId = await getUniverseFromPlace(game.placeId);

            if (!universeId) {
                return null;
            }

            return {
                ...game,
                universeId
            };
        }
    );

    const foundGames = convertedGames.filter(Boolean);

    console.log(`Converted ${foundGames.length} places to universes.`);

    const universeIds = [
        ...new Set(foundGames.map(game => game.universeId))
    ];

    const metadata = await getGameMetadata(universeIds);

    const metadataMap = new Map();

    for (const game of metadata) {
        metadataMap.set(String(game.id), game);
    }

    const checkedGames = [];

    for (const game of foundGames) {
        const info = metadataMap.get(String(game.universeId));

        if (!info || !info.created) continue;

        const createdYear = new Date(info.created).getFullYear();

        checkedGames.push({
            name: info.name || game.name,
            universeId: game.universeId,
            placeId: info.rootPlaceId || game.placeId,
            created: info.created,
            year: createdYear,
            players: game.players,
            thumbnail: game.thumbnail
        });
    }

    const matches = checkedGames.filter(game => {
        return game.year === year;
    });

    const result = {
        query: `Rolimons games created in ${year}`,
        source: "Rolimons",
        totalRolimonsGames: rolimonsGames.length,
        searchCount: sampledGames.length,
        convertedCount: foundGames.length,
        checkedCount: checkedGames.length,
        checkedGames,
        matches
    };

    yearCache.set(year, {
        time: Date.now(),
        data: result
    });

    console.log(`Checked ${checkedGames.length} games.`);
    console.log(`Found ${matches.length} matches from ${year}.`);

    return result;
}

app.get("/", (req, res) => {
    res.send("Roblox Time Machine API is running!");
});

app.get("/debug/:year", async (req, res) => {
    const year = Number(req.params.year);

    if (!Number.isInteger(year) || year < 2006 || year > 2026) {
        return res.status(400).json({
            error: "Invalid year. Choose between 2006 and 2026."
        });
    }

    try {
        const result = await findGames(year);
        res.json(result);
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: error.message
        });
    }
});

app.get("/random/:year", async (req, res) => {
    const year = Number(req.params.year);

    if (!Number.isInteger(year) || year < 2006 || year > 2026) {
        return res.status(400).json({
            error: "Invalid year. Choose between 2006 and 2026."
        });
    }

    try {
        const result = await findGames(year);

        if (result.matches.length === 0) {
            return res.status(404).json({
                error: `No games created in ${year} were found.`,
                year,
                searchCount: result.searchCount,
                checkedCount: result.checkedCount
            });
        }

        const randomIndex = Math.floor(
            Math.random() * result.matches.length
        );

        const selectedGame = result.matches[randomIndex];

        res.json(selectedGame);
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: error.message
        });
    }
});

app.listen(PORT, () => {
    console.log(`Roblox Time Machine API running on http://localhost:${PORT}`);
});
