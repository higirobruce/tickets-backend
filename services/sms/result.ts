/** What a provider said when handed a message. */
export interface SendResult {
  /** The provider's id for it, which its delivery report will carry. */
  messageId?: string;
  accepted: boolean;
  reason?: string;
}
