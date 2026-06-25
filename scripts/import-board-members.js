const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");
const mongoose = require("mongoose");
const ExcelJS = require("exceljs");

// Load environment variables from backend .env
dotenv.config({ path: path.join(__dirname, "../.env") });

const USER = require("../model/user");
const BUILDER = require("../model/builder");
const { encryptData } = require("../utils/crypto");

// Clean and format Date of Birth
function parseDob(value) {
  if (!value) return "";
  if (value instanceof Date) {
    const d = value.getDate().toString().padStart(2, "0");
    const m = (value.getMonth() + 1).toString().padStart(2, "0");
    const y = value.getFullYear();
    return `${d}-${m}-${y}`;
  }
  if (typeof value === "object") {
    if (value.result) return parseDob(value.result);
    if (value.richText) return value.richText.map(t => t.text).join("").trim();
  }
  return String(value).trim();
}

// Clean and format mobile numbers (ensures it is 10 digits)
function parseMobile(value) {
  if (!value) return "";
  if (typeof value === "object" && value.result) {
    value = value.result;
  }
  let str = String(value).replace(/\s+/g, "").trim();
  // Strip decimals if Excel imported it as float
  if (str.includes(".")) {
    str = str.split(".")[0];
  }
  // Strip non-digits
  str = str.replace(/\D/g, "");
  // If it has 12 digits starting with 91, keep last 10
  if (str.length === 12 && str.startsWith("91")) {
    str = str.slice(2);
  }
  return str;
}

// Generate unique email address based on name and mobile suffix
function generateEmail(name, mobile) {
  // Strip prefixes like Mr., Mrs., Ms., Dr., Prof., Pro.
  let cleanName = name.replace(/^(Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.|Pro\.)\s*/i, "").trim();
  // Get first word as first name, convert to lowercase
  let firstName = cleanName.split(/\s+/)[0].toLowerCase();
  // Map common phonetics like "sh" to "s" if matching user example
  firstName = firstName.replace(/sh/g, "s");
  // Remove any non-alphabetic characters
  firstName = firstName.replace(/[^a-z]/g, "");
  
  // Get last 3 digits of mobile
  let suffix = "";
  if (mobile && mobile.length >= 3) {
    suffix = mobile.slice(-3);
  }
  
  return `${firstName}${suffix}@gmail.com`;
}

// Generate random 8-digit numeric password
function generatePassword() {
  return Array.from({ length: 8 }, () => Math.floor(Math.random() * 10)).join("");
}

async function run() {
  const excelFilePath = process.argv[2];
  if (!excelFilePath) {
    console.error("❌ Please provide the Excel file path.");
    console.log("Usage: node scripts/import-board-members.js <path-to-excel-file>");
    process.exit(1);
  }

  const resolvedPath = path.resolve(excelFilePath);
  if (!fs.existsSync(resolvedPath)) {
    console.error(`❌ File not found at path: ${resolvedPath}`);
    process.exit(1);
  }

  if (!process.env.MONGO_URI) {
    console.error("❌ MONGO_URI is missing from your .env file.");
    process.exit(1);
  }

  console.log("Connecting to MongoDB...");
  await mongoose.connect(process.env.MONGO_URI);
  console.log("MongoDB Connected ✅");

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(resolvedPath);
  
  // Get first worksheet
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    console.error("❌ No worksheets found in the Excel workbook.");
    process.exit(1);
  }

  console.log(`Reading sheet: ${worksheet.name}`);

  const credentialsLog = [];
  let successCount = 0;
  let skipCount = 0;

  // Find headers and columns index (Case-insensitive match)
  let nameColIdx = 2;
  let designationColIdx = 3;
  let addressColIdx = 4;
  let dobColIdx = 5;
  let mobileColIdx = 6;

  // Let's print out what the headers look like in row 1
  const headerRow = worksheet.getRow(1);
  headerRow.eachCell((cell, colNumber) => {
    const text = String(cell.value || "").toLowerCase().trim();
    if (text.includes("name")) nameColIdx = colNumber;
    else if (text.includes("designation")) designationColIdx = colNumber;
    else if (text.includes("address")) addressColIdx = colNumber;
    else if (text.includes("birth") || text.includes("dob")) dobColIdx = colNumber;
    else if (text.includes("mobile") || text.includes("phone")) mobileColIdx = colNumber;
  });

  console.log(`Detected column mapping:
  - Name column: ${nameColIdx}
  - Designation column: ${designationColIdx}
  - Address column: ${addressColIdx}
  - Date of Birth column: ${dobColIdx}
  - Mobile column: ${mobileColIdx}`);

  // Fetch the last serial number
  const lastBuilder = await BUILDER.findOne({}, { serialNumber: 1 }).sort({ serialNumber: -1 });
  let nextSerial = (lastBuilder?.serialNumber || 0) + 1;

  // Iterate over worksheet rows (starting at row 2)
  for (let i = 2; i <= worksheet.rowCount; i++) {
    const row = worksheet.getRow(i);
    const name = String(row.getCell(nameColIdx).value || "").trim();
    const designation = String(row.getCell(designationColIdx).value || "").trim();
    const address = String(row.getCell(addressColIdx).value || "").trim();
    const rawDob = row.getCell(dobColIdx).value;
    const rawMobile = row.getCell(mobileColIdx).value;

    if (!name && !rawMobile) {
      // Empty row
      continue;
    }

    const cleanDob = parseDob(rawDob);
    const cleanMobile = parseMobile(rawMobile);

    if (!name) {
      console.warn(`⚠️ Warning: Row ${i} skipped because Name is empty.`);
      skipCount++;
      continue;
    }

    if (!cleanMobile || cleanMobile.length !== 10) {
      console.warn(`⚠️ Warning: Row ${i} (${name}) skipped because mobile number "${cleanMobile || ''}" is invalid (must be 10 digits).`);
      skipCount++;
      continue;
    }

    // Check if user already exists
    const existingUser = await USER.findOne({ number: cleanMobile });
    if (existingUser) {
      console.log(`⏭️ Skipping "${name}" - User with mobile number ${cleanMobile} already exists.`);
      skipCount++;
      continue;
    }

    const plainPassword = generatePassword();
    const encryptedPassword = encryptData(plainPassword);

    try {
      const generatedEmail = generateEmail(name, cleanMobile);

      // Create user credential entry
      const user = await USER.create({
        email: generatedEmail,
        number: cleanMobile,
        password: encryptedPassword,
        role: "user",
        status: "active"
      });

      // Create builder profile entry (marked as Board Member)
      await BUILDER.create({
        userId: user._id,
        serialNumber: nextSerial++,
        name,
        number: cleanMobile,
        location: address,
        homeAddress: address,
        designation,
        dob: cleanDob,
        isBoardMember: true
      });

      credentialsLog.push({
        Name: name,
        Designation: designation,
        Email: generatedEmail,
        Mobile: cleanMobile,
        Password: plainPassword
      });

      successCount++;
      console.log(`✅ Imported: ${name} (${designation}) - Email: ${generatedEmail} - Serial: ${nextSerial - 1}`);
    } catch (err) {
      console.error(`❌ Failed to import "${name}":`, err.message);
      skipCount++;
    }
  }

  // Save credentials report to file
  if (credentialsLog.length > 0) {
    const reportPath = path.join(process.cwd(), "imported_board_members_passwords.json");
    fs.writeFileSync(reportPath, JSON.stringify(credentialsLog, null, 2));
    
    // Also save as plain text for quick copy
    const textReportPath = path.join(process.cwd(), "imported_board_members_passwords.txt");
    const textLines = credentialsLog.map(c => `Name: ${c.Name}\nDesignation: ${c.Designation}\nEmail: ${c.Email}\nMobile: ${c.Mobile}\nPassword: ${c.Password}\n-----------------------------------`).join("\n");
    fs.writeFileSync(textReportPath, textLines);

    console.log(`\n🎉 Credentials report saved!
  - JSON format: ${reportPath}
  - Text format: ${textReportPath}
  (Keep these files safe! They contain generated passwords for the imported Board Members)`);
  }

  console.log(`\nImport Summary:
  - Total Imported: ${successCount}
  - Total Skipped: ${skipCount}\n`);

  await mongoose.connection.close();
  console.log("Database connection closed.");
  process.exit(0);
}

run().catch(err => {
  console.error("❌ Fatal Error running the import script:", err);
  process.exit(1);
});
