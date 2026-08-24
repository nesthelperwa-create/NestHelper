# Form Endpoint Field Examples

These examples are illustrative only. The current form components/server routes are the source of truth for accepted fields and validation.

## Customer service request → `/api/submit-request`

Example:

```json
{
  "name": "Sarah M.",
  "phone": "425-555-1234",
  "email": "sarah@example.com",
  "service": "Parent Reset Plan",
  "address": "Woodinville, WA",
  "city": "Woodinville",
  "zip": "98072",
  "preferredDate": "Friday morning",
  "pets": "One friendly dog, will be secured",
  "accessNotes": "Park in driveway",
  "message": "Kitchen, playroom, and living area reset if possible"
}
```

Do not reintroduce legacy 2-Hour Parent Reset or 4-Hour Helper Block into the current public form just because old records remain supported internally.

## Helper application → `/api/submit-helper-application`

Example:

```json
{
  "name": "Applicant Name",
  "phone": "425-555-1234",
  "email": "applicant@example.com",
  "city": "Bothell",
  "availability": "Weekends and weekday evenings",
  "hasTransportation": "Yes",
  "interestedServices": "Home reset, errands, laundry pickup",
  "experience": "Previous cleaning and family support experience",
  "canPassBackgroundCheck": "Yes"
}
```

## Partner application → `/api/submit-partner-application`

Example:

```json
{
  "businessName": "Example Cleaning LLC",
  "contactName": "Owner Name",
  "phone": "425-555-1234",
  "email": "owner@example.com",
  "servicesOffered": "Cleaning and home-support services",
  "serviceArea": "Woodinville, Bothell, Kirkland",
  "insured": "Yes",
  "businessLicense": "Yes"
}
```

## Contact message → `/api/submit-contact`

Example:

```json
{
  "name": "Visitor Name",
  "phone": "425-555-1234",
  "email": "visitor@example.com",
  "subject": "Question about Laundry Rescue",
  "message": "Do you offer fragrance-free detergent?"
}
```
