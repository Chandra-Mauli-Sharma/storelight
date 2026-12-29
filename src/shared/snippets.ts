import type { Engine } from './types'

export interface Snippet { short: string; name: string; text: string }

/** Typed names for what is written most. A place in ${} is selected, and Tab goes to the next one. */
const SQL: Snippet[] = [
  { short: 'sel', name: 'Rows of a table', text: 'SELECT *\nFROM ${table}\nWHERE ${condition}\nLIMIT 100;' },
  { short: 'cnt', name: 'Count by group', text: 'SELECT ${column}, count(*) AS n\nFROM ${table}\nGROUP BY ${column}\nORDER BY n DESC;' },
  { short: 'dup', name: 'Values that repeat', text: 'SELECT ${column}, count(*) AS n\nFROM ${table}\nGROUP BY ${column}\nHAVING count(*) > 1\nORDER BY n DESC;' },
  { short: 'ins', name: 'Add a row', text: 'INSERT INTO ${table} (${columns})\nVALUES (${values});' },
  { short: 'upd', name: 'Change rows', text: 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};' },
  { short: 'cte', name: 'Query with a named part', text: 'WITH ${name} AS (\n  ${query}\n)\nSELECT *\nFROM ${name};' },
]
/** The bodies of requests that are hard to remember. */
const ELASTIC: Snippet[] = [
  { short: 'sea', name: 'Search an index', text: 'GET /${index}/_search\n{\n  "query": { "match": { "${field}": "${words}" } },\n  "size": 100\n}' },
  { short: 'fil', name: 'Search with several conditions', text: 'GET /${index}/_search\n{\n  "query": {\n    "bool": {\n      "filter": [\n        { "term": { "${field}": "${value}" } },\n        { "range": { "${date}": { "gte": "now-7d/d" } } }\n      ]\n    }\n  }\n}' },
  { short: 'cnt', name: 'Count by group', text: 'GET /${index}/_search\n{\n  "size": 0,\n  "aggs": {\n    "${name}": { "terms": { "field": "${field}", "size": 20 } }\n  }\n}' },
  { short: 'day', name: 'Count by day', text: 'GET /${index}/_search\n{\n  "size": 0,\n  "aggs": {\n    "day": { "date_histogram": { "field": "${date}", "calendar_interval": "day" } }\n  }\n}' },
  { short: 'upd', name: 'Change documents', text: 'POST /${index}/_update_by_query\n{\n  "query": { "term": { "${field}": "${value}" } },\n  "script": { "source": "ctx._source.${field} = params.value", "params": { "value": "${new}" } }\n}' },
]
const COSMOS: Snippet[] = [
  { short: 'sel', name: 'Items of a partition', text: 'SELECT *\nFROM ${table} c\nWHERE c.${key} = ${value};' },
  { short: 'grp', name: 'Count by a field', text: 'SELECT c.${field}, COUNT(1) AS n\nFROM ${table} c\nGROUP BY c.${field};' },
  { short: 'arr', name: 'Open a list inside of items', text: 'SELECT c.id, t AS ${tag}\nFROM ${table} c\nJOIN t IN c.${list};' },
  { short: 'ins', name: 'Add an item', text: 'INSERT INTO ${table} {\n  "id": "${id}",\n  "${key}": ${value}\n};' },
  { short: 'upd', name: 'Change items', text: 'UPDATE ${table} c\nSET c.${field} = ${value}\nWHERE c.id = "${id}";' },
  { short: 'del', name: 'Delete items', text: 'DELETE FROM ${table} c\nWHERE c.id = "${id}";' },
  { short: 'cnt', name: 'Count the items of a container', text: 'SELECT VALUE COUNT(1) FROM ${table} c;' },
]
const DYNAMO: Snippet[] = [
  { short: 'sel', name: 'Items of a partition', text: 'SELECT *\nFROM ${table}\nWHERE ${key} = ${value};' },
  { short: 'idx', name: 'Items through an index', text: 'SELECT *\nFROM ${table}.${index}\nWHERE ${key} = ${value};' },
  { short: 'ins', name: 'Add an item', text: "INSERT INTO ${table}\nVALUE {'${key}': ${value}};" },
  { short: 'upd', name: 'Change an item', text: 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${key} = ${id};' },
  { short: 'del', name: 'Delete an item', text: 'DELETE FROM ${table}\nWHERE ${key} = ${id};' },
  { short: 'trx', name: 'Changes that belong together', text: 'BEGIN;\n${statement};\nCOMMIT;' },
  { short: 'cnt', name: 'Count the items of a table', text: 'Scan { "TableName": "${table}", "Select": "COUNT" }' },
]
const CASSANDRA: Snippet[] = [
  { short: 'sel', name: 'Rows of a partition', text: 'SELECT *\nFROM ${table}\nWHERE ${key} = ${value}\nLIMIT 100;' },
  { short: 'ins', name: 'Add a row', text: 'INSERT INTO ${table} (${columns})\nVALUES (${values});' },
  { short: 'upd', name: 'Change a row', text: 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${key} = ${id};' },
  { short: 'bat', name: 'Changes that belong together', text: 'BEGIN BATCH\n  ${statement};\nAPPLY BATCH;' },
  { short: 'tab', name: 'New table', text: 'CREATE TABLE ${name} (\n  ${key} uuid,\n  ${sorted} timestamp,\n  ${column} text,\n  PRIMARY KEY (${key}, ${sorted})\n) WITH CLUSTERING ORDER BY (${sorted} DESC);' },
]
const ORACLE: Snippet[] = [
  ...SQL.map((s) => ({ ...s, text: s.text.replace('LIMIT 100', 'FETCH FIRST 100 ROWS ONLY') })),
  { short: 'blk', name: 'Block of PL/SQL', text: "BEGIN\n  ${statement};\n  DBMS_OUTPUT.PUT_LINE('${done}');\nEND;\n/" },
]
const CYPHER: Snippet[] = [
  { short: 'match', name: 'Find nodes', text: 'MATCH (n:${Label})\nWHERE n.${property} = ${value}\nRETURN n\nLIMIT 100;' },
  { short: 'rel', name: 'Follow relationships', text: 'MATCH (a:${Label})-[r:${TYPE}]->(b)\nRETURN a, r, b\nLIMIT 100;' },
  { short: 'path', name: 'Shortest path between two nodes', text: 'MATCH p = shortestPath((a:${Label} {${property}: ${first}})-[*..6]-(b:${Label} {${property}: ${second}}))\nRETURN p;' },
  { short: 'near', name: 'Everything around a node', text: 'MATCH (n:${Label} {${property}: ${value}})-[r]-(m)\nRETURN n, r, m\nLIMIT 100;' },
  { short: 'merge', name: 'Make a node if it is not there', text: 'MERGE (n:${Label} {${property}: ${value}})\nON CREATE SET n.created = datetime()\nRETURN n;' },
  { short: 'cnt', name: 'Count by a value', text: 'MATCH (n:${Label})\nRETURN n.${property} AS value, count(*) AS count\nORDER BY count DESC\nLIMIT 100;' },
  { short: 'idx', name: 'Index', text: 'CREATE INDEX ${name} IF NOT EXISTS FOR (n:${Label}) ON (n.${property});' },
]
const COUCH: Snippet[] = [
  { short: 'find', name: 'Find documents', text: 'POST /${database}/_find\n{\n  "selector": { "${field}": { "$gt": ${value} } },\n  "limit": 100\n}' },
  { short: 'idx', name: 'Index to sort and find by', text: 'POST /${database}/_index\n{ "index": { "fields": ["${field}"] }, "name": "${name}" }' },
  { short: 'view', name: 'View that counts', text: 'PUT /${database}/_design/${design}\n{\n  "views": {\n    "${view}": { "map": "function (doc) { emit(doc.${field}, 1) }", "reduce": "_count" }\n  }\n}' },
  { short: 'ask', name: 'Read a view', text: 'GET /${database}/_design/${design}/_view/${view}?group=true' },
  { short: 'patch', name: 'Change some fields', text: 'PATCH /${database}/${id}\n{ "${field}": ${value} }' },
]
const QDRANT: Snippet[] = [
  { short: 'find', name: 'Find points', text: 'POST /collections/${collection}/points/scroll\n{\n  "filter": { "must": [{ "key": "${field}", "match": { "value": ${value} } }] },\n  "limit": 100,\n  "with_payload": true\n}' },
  { short: 'near', name: 'Points near to another one', text: 'POST /collections/${collection}/points/query\n{ "query": ${id}, "limit": 10, "with_payload": true }' },
  { short: 'idx', name: 'Index to sort and find by', text: 'PUT /collections/${collection}/index?wait=true\n{ "field_name": "${field}", "field_schema": "integer" }' },
  { short: 'cnt', name: 'Count each value of an indexed field', text: 'POST /collections/${collection}/facet\n{ "key": "${field}", "limit": 100, "exact": true }' },
  { short: 'set', name: 'Change some fields', text: 'POST /collections/${collection}/points/payload?wait=true\n{ "payload": { "${field}": ${value} }, "points": [${id}] }' },
]
const INFLUX: Snippet[] = [
  { short: 'sel', name: 'Newest points', text: 'SELECT *\nFROM ${table}\nWHERE time > now() - 1h\nORDER BY time DESC\nLIMIT 100;' },
  { short: 'avg', name: 'Average for each span of time', text: 'SELECT mean(${field})\nFROM ${table}\nWHERE time > now() - 24h\nGROUP BY time(15m), ${tag} fill(none);' },
  { short: 'last', name: 'Last value of each', text: 'SELECT last(${field})\nFROM ${table}\nGROUP BY ${tag};' },
  { short: 'ins', name: 'Write a point', text: 'INSERT ${table},${tag}=${name} ${field}=${value}' },
  { short: 'tags', name: 'Values of a tag', text: 'SHOW TAG VALUES FROM ${table} WITH KEY = ${tag};' },
]
const FIRESTORE: Snippet[] = [
  { short: 'find', name: 'Find documents', text: 'db.collection("${collection}")\n  .where("${field}", "==", ${value})\n  .limit(100)\n  .get()' },
  { short: 'sort', name: 'The highest ones', text: 'db.collection("${collection}").orderBy("${field}", "desc").limit(10).get()' },
  { short: 'cnt', name: 'Count documents', text: 'db.collection("${collection}").where("${field}", "==", ${value}).count().get()' },
  { short: 'group', name: 'All collections with one name', text: 'db.collectionGroup("${collection}").limit(100).get()' },
  { short: 'add', name: 'Add a document', text: 'db.collection("${collection}").add({ ${field}: ${value}, created: FieldValue.serverTimestamp() })' },
  { short: 'upd', name: 'Change some fields', text: 'db.doc("${collection}/${id}").update({ ${field}: ${value} })' },
]
const KAFKA: Snippet[] = [
  { short: 'sel', name: 'Newest messages', text: 'SELECT *\nFROM ${topic}\nLIMIT 100;' },
  { short: 'find', name: 'Messages with a value inside', text: "SELECT *\nFROM ${topic}\nWHERE value.${field} = '${value}'\nLIMIT 100;" },
  { short: 'time', name: 'Messages of a span of time', text: "SELECT *\nFROM ${topic}\nWHERE time BETWEEN '${from}' AND '${to}'\nORDER BY time;" },
  { short: 'ins', name: 'Send a message', text: "INSERT INTO ${topic} (key, value)\nVALUES ('${key}', '${value}');" },
  { short: 'lag', name: 'Who reads a topic, and how far behind', text: 'SHOW GROUPS FROM ${topic};' },
  { short: 'move', name: 'Let a group read again from a time', text: "ALTER GROUP ${group} MOVE TO '${time}' IN ${topic};" },
]
export const builtIn = (engine: Engine): Snippet[] =>
  engine === 'oracle' ? ORACLE : engine === 'elastic' ? ELASTIC : engine === 'cassandra' ? CASSANDRA : engine === 'dynamo' ? DYNAMO : engine === 'cosmos' ? COSMOS : engine === 'influx' ? INFLUX : engine === 'couch' ? COUCH : engine === 'kafka' ? KAFKA : engine === 'qdrant' ? QDRANT : engine === 'firestore' ? FIRESTORE : engine === 'neo4j' ? CYPHER : engine === 'mongodb' || engine === 'redis' ? [] : engine === 'mssql' ? SQL.map((s) => (s.short === 'sel' ? { ...s, text: 'SELECT TOP 100 *\nFROM ${table}\nWHERE ${condition};' } : s)) : SQL.filter((s) => engine !== 'clickhouse' || s.short !== 'upd')

/** Why a short name does not work, or null. */
export function shortProblem(short: string, others: string[]): string | null {
  if (!/^[\p{L}_][\p{L}\p{N}_]{1,29}$/u.test(short)) return 'A short name has 2 to 30 letters, digits or underscores, and starts with a letter.'
  return others.some((o) => o.toLowerCase() === short.toLowerCase()) ? 'Another query has this short name.' : null
}
