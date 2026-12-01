import { ticketModel } from "../models/tickets";
import { ticketQuery } from "../services/ticketCodes";

export async function getAllTickets(scope: any = {}) {
  return ticketModel.find(scope).sort({ createdAt: -1 });
}

export async function getTicketById(id: string) {
  return ticketModel.findById(id);
}

/** A ticket by what someone typed, scanned or opened: its code, or an older ticket's number. */
export async function findTicket(typed: string) {
  const query = ticketQuery(typed);
  return query ? ticketModel.findOne(query) : null;
}

export async function updateTicket(id: string, updates: any) {
  return ticketModel.findByIdAndUpdate(id, { $set: updates }, { new: true });
}

export default async function createTicket(ticketDoc: any) {
  const newTicket = new ticketModel(ticketDoc);
  return newTicket.save();
}
