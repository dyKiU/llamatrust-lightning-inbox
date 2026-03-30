# LightningInboxClient — drop this into Llamatrust lib/
# 
# config/initializers/lightning_inbox.rb:
#   LIGHTNING_INBOX = LightningInboxClient.new(
#     base_url: ENV['LIGHTNING_INBOX_URL'],   # http://163.245.210.104/inbox
#     api_key:  ENV['LIGHTNING_INBOX_API_KEY']
#   )
#
# Usage:
#   inbox = LIGHTNING_INBOX.create_inbox
#   # => { inbox_id:, email:, invoice:, amount_sats:, status: }
#
#   LIGHTNING_INBOX.inbox_status(inbox[:inbox_id])
#   # => { paid:, email:, inbox_id: }
#
#   LIGHTNING_INBOX.get_messages(inbox[:inbox_id])
#   # => { messages: [...] }

require 'net/http'
require 'json'
require 'uri'

class LightningInboxClient
  class Error < StandardError; end
  class PaymentRequired < Error; end
  class NotFound < Error; end
  class Unauthorized < Error; end

  def initialize(base_url:, api_key:)
    @base_url = base_url.chomp('/')
    @api_key = api_key
  end

  # Create a new disposable inbox.
  # Returns hash with :inbox_id, :email, :invoice, :amount_sats, :status
  def create_inbox
    response = post('/api/v1/inboxes')
    symbolize(response)
  end

  # Poll payment status.
  # Returns { paid: bool, email:, inbox_id: }
  def inbox_status(inbox_id)
    response = get("/api/v1/inboxes/#{inbox_id}/status")
    symbolize(response)
  end

  # Get inbox messages (requires payment).
  # Returns { inbox_id:, email:, messages: [...] }
  def get_messages(inbox_id)
    response = get("/api/v1/inboxes/#{inbox_id}")
    symbolize(response)
  end

  # Wait for payment, polling every interval_seconds.
  # Yields status hash on each poll. Returns when paid or timeout.
  def wait_for_payment(inbox_id, timeout: 300, interval: 5)
    deadline = Time.now + timeout
    loop do
      status = inbox_status(inbox_id)
      yield status if block_given?
      return status if status[:paid]
      raise Error, "Payment timeout after #{timeout}s" if Time.now > deadline
      sleep interval
    end
  end

  private

  def get(path)
    uri = URI("#{@base_url}#{path}")
    req = Net::HTTP::Get.new(uri)
    req['Authorization'] = "Bearer #{@api_key}"
    req['Content-Type'] = 'application/json'
    execute(uri, req)
  end

  def post(path, body = nil)
    uri = URI("#{@base_url}#{path}")
    req = Net::HTTP::Post.new(uri)
    req['Authorization'] = "Bearer #{@api_key}"
    req['Content-Type'] = 'application/json'
    req.body = body.to_json if body
    execute(uri, req)
  end

  def execute(uri, req)
    Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https') do |http|
      res = http.request(req)
      body = JSON.parse(res.body, symbolize_names: true) rescue {}
      case res.code.to_i
      when 200, 201 then body
      when 401 then raise Unauthorized, 'Invalid API key'
      when 402 then raise PaymentRequired, body[:error]
      when 404 then raise NotFound, body[:error]
      else raise Error, "HTTP #{res.code}: #{body[:error] || res.body}"
      end
    end
  end

  def symbolize(hash)
    hash
  end
end
