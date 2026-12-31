import { mongoReminderReports } from "@/components/NotificationListener/therapyReminders"
import * as MongoStorage from "@grammyjs/storage-mongodb"
import { config } from "dotenv"
import { cwd } from "process"
import { createDomBot } from "@/createDomBot"
import { SessionData } from "@/common/types/sessionData"
import { DbConnection, getSessions } from "@/services/db/connectDB"
import NotificationListener from "@/components/NotificationListener/notificationListener"
import { mongoAssignmentReports } from "@/components/NotificationListener/applicationAssignments"
import {
  setDefaultBotCommands,
  startApplicationMessageListener,
  startNotificationListener,
} from "@/startup"

/** ENVIROMENT */
config({ path: cwd() + "/config/.env" })

/** DB CONNECTION */
const connection = await DbConnection.getConnection()
const sessions = getSessions(connection)
const database = connection.db
if (!database) throw new Error("MongoDB connection is unavailable")

/** BOT */
const domBot = createDomBot({
  sessionStorage: new MongoStorage.MongoDBAdapter<SessionData>({
    collection: sessions,
  }),
})

await setDefaultBotCommands(domBot)
await startNotificationListener(domBot, sessions, (bot, storage) =>
  NotificationListener.start(bot, storage, {
    reminderReports: mongoReminderReports(
      database.collection("therapy_reminder_reports")
    ),
    assignmentReports: mongoAssignmentReports(
      database.collection("application_assignment_reports")
    ),
  })
)
startApplicationMessageListener(domBot)

export default domBot
