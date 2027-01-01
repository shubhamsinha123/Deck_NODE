/* eslint-disable no-console */
require('dotenv').config();
const mongoose = require('mongoose');
const adminService = require('../services/admin.service');

function parseCliArgs(argv) {
  const args = {};
  argv.forEach((arg) => {
    if (arg.startsWith('--mid=')) args.MID = arg.slice(6);
    if (arg.startsWith('--mpin=')) args.MPIN = arg.slice(7);
    if (arg.startsWith('--name=')) args.name = arg.slice(7);
  });
  return args;
}

async function run() {
  const uri = process.env.MONGODB_URI || process.env.PATH_API;
  if (!uri) {
    console.error('Error: MONGODB_URI (or PATH_API) is required.');
    process.exit(1);
  }

  const cli = parseCliArgs(process.argv.slice(2));
  const MID = cli.MID || process.env.MASTER_INIT_MID;
  const MPIN = cli.MPIN || process.env.MASTER_INIT_MPIN;
  const name = cli.name || process.env.MASTER_INIT_NAME || 'Master Admin';

  if (!MID || !MPIN) {
    console.error(
      'Error: Provide MASTER_INIT_MID & MASTER_INIT_MPIN in .env or --mid=<MID> --mpin=<MPIN>.',
    );
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    const result = await adminService.ensureInitialMaster({ MID, MPIN, name });
    if (result.created) {
      console.log(`✅ Initial master admin '${result.admin.MID}' created.`);
    } else {
      console.log(`ℹ️ Skipped: ${result.reason}`);
    }
  } finally {
    await mongoose.connection.close(false);
  }
}

run().catch((err) => {
  console.error('❌ Failed to seed initial master:', err.message);
  process.exit(1);
});
