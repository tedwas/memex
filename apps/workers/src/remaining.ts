import { closeQmdStore, getQmdStore } from "@memex/shared/server";
const store = await getQmdStore();
console.log((await store.getIndexHealth()).needsEmbedding);
await closeQmdStore();
