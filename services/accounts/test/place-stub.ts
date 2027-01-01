/** Stands for an account's process in a test of the places: says where it would listen, and stays. */
process.stdout.write('{"port":1}\n');
process.stdin.on("end", () => process.exit(0)).resume();
