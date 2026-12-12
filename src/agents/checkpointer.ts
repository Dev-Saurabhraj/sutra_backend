import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

/**
 * LangGraph's memory for every order, in the same Postgres but in its own "langgraph" schema, so Prisma
 * (which owns "public") never sees or drops these tables.
 */
export async function postgresCheckpointer(databaseUrl: string): Promise<PostgresSaver> {
  const url = new URL(databaseUrl);
  url.search = ""; // Prisma's ?schema=public means nothing to node-postgres
  const saver = PostgresSaver.fromConnString(url.toString(), { schema: "langgraph" });
  await saver.setup();
  return saver;
}
