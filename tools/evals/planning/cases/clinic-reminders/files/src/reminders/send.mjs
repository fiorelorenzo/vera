// The reminders of an invented clinic: by mail, the day before.
export async function sendReminders(bookings, mail, day) {
  for (const booking of bookings.filter((each) => each.day === day)) {
    await mail.send(booking.email, "Your appointment is tomorrow");
  }
}
