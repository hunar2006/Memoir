import { expect, it } from "vitest";
import { answersLocally, intent } from "../../ask/intents";
import questionSet from "../ask/questions.json";

const questions = questionSet as [string, string, string?][];
const projects = ["lantern", "orchard", "paperboat"];

it("only answers a typed question locally when the screen is right", () => {
  let local = 0;
  for (const [question, expected, project] of questions) {
    const destination = intent(question, projects);
    if (!answersLocally(destination)) continue;
    local += 1;
    expect(destination!.name, question).toBe(expected);
    if (project) expect(destination!.props.project, question).toBe(project);
  }
  // A useful share of questions skips the model entirely.
  expect(local).toBeGreaterThanOrEqual(10);
});

it("reads 'where did I leave off' as the handoff", () => {
  expect(intent("Where did I leave off on Lantern?", projects)?.name).toBe(
    "HandoffCard",
  );
});

it("opens the latest handoff when no project is named", () => {
  const destination = intent("Where did I leave off?", projects, "lantern");
  expect(destination?.name).toBe("HandoffCard");
  expect(destination?.props.project).toBe("lantern");
  expect(answersLocally(destination)).toBe(true);
});

it("widens a decision search that finds nothing", () => {
  const destination = intent("What did we decide about pricing?", projects);
  expect(destination?.props).toMatchObject({ query: "pricing", widen: true });
});

it("leaves database connectivity to search and keeps app setup in Apps", () => {
  expect(intent("Why can't I connect to the database?", projects)).toBeNull();
  expect(intent("Why can't I connect to MariaDB?", projects)).toBeNull();
  expect(intent("Why can’t I connect to MariaDB?", projects)).toBeNull();
  expect(
    intent("How did we set up the database connection?", projects),
  ).toBeNull();
  expect(intent("Which database permissions did we use?", projects)).toBeNull();
  expect(intent("Why did the Postgres connection fail?", projects)).toBeNull();
  expect(
    intent("Why does my app fail to connect to Postgres?", projects),
  ).toBeNull();
  expect(
    intent("Why did the SQL Server connection fail?", projects),
  ).toBeNull();
  expect(
    intent(
      "How do I connect my editor app to Memoir so it can read my database notes?",
      projects,
    )?.name,
  ).toBe("ToolStatus");
  expect(intent("Connect my editor app", projects)?.name).toBe("ToolStatus");
});

it.each([
  "Why can’t I connect to Redis?",
  "Why can't I connect to DuckDB?",
  "Why can't I connect to the staging cluster?",
  "Why can't my app connect to the queue?",
  "Why can’t I connect to the database with the credentials I saved in Memoir?",
  "Why can't I connect to the staging cluster with my notes in Memoir?",
  "How did we set up the database connection with the credentials I saved in Memoir?",
  "How did we set up the Postgres connection with the credentials I saved in Memoir?",
  "How did we set up Redis using the instructions I copied to Memoir?",
  "How did we set up the Postgres connection with Memoir credentials?",
  "How did we set up the connection with the credentials I saved in Memoir for Postgres?",
  "With credentials saved in Memoir, how did we set up Postgres?",
  "Why can't I connect to the database with Memoir credentials?",
  "How did we set up the connection using Memoir notes for Postgres?",
  "How did we set up the connection in Memoir notes for Postgres?",
  "How do I connect with my Memoir credentials to Postgres?",
  "Why did my connection to Cassandra fail?",
  "Why did my connection to the staging cluster fail?",
  "Why did the connection to Cassandra with Memoir credentials fail?",
])("leaves a connection to another service in search: %s", (question) => {
  expect(intent(question, projects)).toBeNull();
});

it.each([
  "How do I set up Cursor to work with Memoir and read my database notes?",
  "How do I set up Cursor on Windows to connect to Memoir and read my database notes?",
  "How do I set up Memoir for my editor to read database notes?",
  "How do I connect Cursor to Memoir to read my database notes?",
  "How do I connect Cursor to the Memoir MCP server to read my database notes?",
  "Why did the Memoir connection fail?",
  "Why did my editor fail to connect to Memoir?",
  "Why can't I connect Cursor to Memoir?",
  "Why can’t I connect to Memoir?",
  "Why can’t I connect?",
  "To read my database notes, how do I connect Cursor to Memoir?",
  "To read my database notes, how do I set up Cursor to work with Memoir?",
  "To read my database notes, how do I set up Memoir for Cursor?",
  "To read my database notes, why did my Memoir connection fail?",
  "How do I set up Cursor for use with Memoir to read my database notes?",
  "How do I set up Cursor to use Memoir to read my database notes?",
  "Why does my editor connection to Memoir fail when I try to read my database notes?",
  "How do I connect Cursor with Memoir to read my database notes?",
  "Why can't I connect with my credentials to Memoir to read my database notes?",
])("keeps app connection help in Apps: %s", (question) => {
  expect(intent(question, projects)?.name).toBe("ToolStatus");
});
