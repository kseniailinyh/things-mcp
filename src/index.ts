import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import Database from "better-sqlite3";
import { homedir } from "os";
import { existsSync } from "fs";
import path from "path";

// Things 3 database paths (current and legacy)
const THINGS_DB_PATHS = [
  path.join(
    homedir(),
    "Library/Group Containers/JLMPQHK86H.com.culturedcode.ThingsMac/ThingsData-XLGD9/Things Database.thingsdatabase/main.sqlite"
  ),
  path.join(
    homedir(),
    "Library/Group Containers/JLMPQHK86H.com.culturedcode.ThingsMac/Things Database.thingsdatabase/main.sqlite"
  ),
];

function findDatabase(): string {
  for (const dbPath of THINGS_DB_PATHS) {
    if (existsSync(dbPath)) return dbPath;
  }
  throw new Error(
    `Things 3 database not found. Checked:\n${THINGS_DB_PATHS.join("\n")}\n\nMake sure Things 3 is installed and has been opened at least once.`
  );
}

function openDb(): Database.Database {
  const dbPath = findDatabase();
  return new Database(dbPath, { readonly: true });
}

// Convert YYYY-MM-DD to start/end Unix timestamps (local timezone)
function dayBounds(dateStr: string): { start: number; end: number } {
  const d = new Date(dateStr + "T00:00:00");
  const start = d.getTime() / 1000;
  const end = start + 86400;
  return { start, end };
}

// Things 3 stopDate is a Unix timestamp (seconds since 1970-01-01)
function unixToDateStr(unix: number): string {
  const d = new Date(unix * 1000);
  return d.toLocaleDateString("sv-SE"); // YYYY-MM-DD format
}

function dateToUnix(dateStr: string): number {
  return new Date(dateStr + "T00:00:00").getTime() / 1000;
}

// Monday of the week containing the given date
function getMonday(dateStr: string): Date {
  const d = new Date(dateStr + "T00:00:00");
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  return new Date(d.setDate(diff));
}

function formatDate(d: Date): string {
  return d.toLocaleDateString("sv-SE");
}

interface TaskRow {
  title: string;
  stopDate: number;
  projectTitle: string | null;
  areaTitle: string | null;
  tags: string | null;
}

function queryCompletedTasks(
  db: Database.Database,
  cocoaStart: number,
  cocoaEnd: number,
  projectFilter?: string[]
): TaskRow[] {
  let sql = `
    SELECT
      t.title,
      t.stopDate,
      p.title AS projectTitle,
      a.title AS areaTitle,
      GROUP_CONCAT(tg.title, ', ') AS tags
    FROM TMTask t
    LEFT JOIN TMTask p ON t.project = p.uuid AND p.type = 1
    LEFT JOIN TMArea a ON COALESCE(t.area, p.area) = a.uuid
    LEFT JOIN TMTaskTag tt ON tt.tasks = t.uuid
    LEFT JOIN TMTag tg ON tt.tags = tg.uuid
    WHERE t.status = 3
      AND t.type = 0
      AND t.trashed = 0
      AND t.stopDate >= ?
      AND t.stopDate < ?
  `;

  const params: (number | string)[] = [cocoaStart, cocoaEnd];

  if (projectFilter && projectFilter.length > 0) {
    const placeholders = projectFilter.map(() => "?").join(", ");
    sql += ` AND p.title IN (${placeholders})`;
    params.push(...projectFilter);
  }

  sql += ` GROUP BY t.uuid ORDER BY t.stopDate ASC`;

  return db.prepare(sql).all(...params) as TaskRow[];
}

// Create the MCP server
const server = new McpServer({
  name: "things-mcp",
  version: "1.0.0",
});

// Tool 1: get_completed_by_date
server.tool(
  "get_completed_by_date",
  "Get all tasks completed on a specific date from Things 3",
  {
    date: z.string().describe("Date in YYYY-MM-DD format"),
  },
  async ({ date }) => {
    const db = openDb();
    try {
      const cocoaStart = dateToUnix(date);
      const cocoaEnd = cocoaStart + 86400;
      const tasks = queryCompletedTasks(db, cocoaStart, cocoaEnd);

      const result = {
        date,
        total: tasks.length,
        tasks: tasks.map((t) => ({
          title: t.title,
          project: t.projectTitle ?? null,
          area: t.areaTitle ?? null,
          tags: t.tags ?? null,
        })),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } finally {
      db.close();
    }
  }
);

// Tool 2: get_weekly_summary
server.tool(
  "get_weekly_summary",
  "Get a summary of completed tasks for the entire week (Mon–Sun) containing the given date",
  {
    week_of: z
      .string()
      .describe("Any date within the desired week, in YYYY-MM-DD format"),
  },
  async ({ week_of }) => {
    const db = openDb();
    try {
      const monday = getMonday(week_of);
      const cocoaStart = dateToUnix(formatDate(monday));
      const cocoaEnd = cocoaStart + 7 * 86400;
      const tasks = queryCompletedTasks(db, cocoaStart, cocoaEnd);

      // Group by day
      const days: Record<string, { title: string; project: string | null; area: string | null; tags: string | null }[]> = {};
      for (let i = 0; i < 7; i++) {
        const d = new Date(monday);
        d.setDate(d.getDate() + i);
        days[formatDate(d)] = [];
      }

      for (const t of tasks) {
        const dateStr = unixToDateStr(t.stopDate);
        if (days[dateStr]) {
          days[dateStr].push({
            title: t.title,
            project: t.projectTitle ?? null,
            area: t.areaTitle ?? null,
            tags: t.tags ?? null,
          });
        }
      }

      const result = {
        week_start: formatDate(monday),
        week_end: formatDate(
          new Date(monday.getTime() + 6 * 86400 * 1000)
        ),
        total: tasks.length,
        days: Object.entries(days).map(([date, dayTasks]) => ({
          date,
          count: dayTasks.length,
          tasks: dayTasks,
        })),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } finally {
      db.close();
    }
  }
);

// Tool 3: get_project_report
server.tool(
  "get_project_report",
  "Get completed tasks for specific projects within a date range",
  {
    projects: z
      .array(z.string())
      .describe("List of project names to filter by"),
    from: z.string().describe("Start date in YYYY-MM-DD format"),
    to: z.string().describe("End date in YYYY-MM-DD format (inclusive)"),
  },
  async ({ projects, from, to }) => {
    const db = openDb();
    try {
      const cocoaStart = dateToUnix(from);
      const cocoaEnd = dateToUnix(to) + 86400; // inclusive end date
      const tasks = queryCompletedTasks(db, cocoaStart, cocoaEnd, projects);

      // Group by project
      const byProject: Record<
        string,
        { title: string; completedOn: string; area: string | null; tags: string | null }[]
      > = {};
      for (const p of projects) {
        byProject[p] = [];
      }

      for (const t of tasks) {
        const proj = t.projectTitle ?? "No Project";
        if (!byProject[proj]) byProject[proj] = [];
        byProject[proj].push({
          title: t.title,
          completedOn: unixToDateStr(t.stopDate),
          area: t.areaTitle ?? null,
          tags: t.tags ?? null,
        });
      }

      const result = {
        from,
        to,
        projects: Object.entries(byProject).map(([name, projTasks]) => ({
          project: name,
          completedCount: projTasks.length,
          tasks: projTasks,
        })),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } finally {
      db.close();
    }
  }
);

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Failed to start Things MCP server:", err);
  process.exit(1);
});
