/**
 * Seed pgvector script
 * Handles seeding for the Vector Rules Database.
 */

export async function seedDatabase() {
    console.log("Seeding pgvector database...");
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
    seedDatabase();
}
